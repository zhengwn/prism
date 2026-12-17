"""User-authored knowledge with one verifiable passage per unit."""

import re
import unicodedata
from datetime import datetime, timezone
from hashlib import sha256
from typing import Literal
from uuid import uuid4

from fastapi import HTTPException
from pydantic import ConfigDict, Field

from prism_sidecar.db import get_read_db
from prism_sidecar.models import _CamelBase
from prism_sidecar.store._tx import write_transaction

Kind = Literal["concept", "method", "lesson", "research", "case"]
State = Literal["candidate", "confirmed"]
COLUMNS = (
    "id,item_id,kind,title,claim,problem,principle,practice,conditions,limitations,"
    "quote,start_pos,fingerprint,state,revision,updated_at"
)


class Draft(_CamelBase):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, strict=True)
    item_id: str = Field(min_length=1)
    kind: Kind
    title: str = Field(min_length=1, max_length=200)
    claim: str = Field(min_length=1, max_length=2000)
    problem: str = Field(default="", max_length=1000)
    principle: str = Field(default="", max_length=1000)
    practice: str = Field(default="", max_length=1000)
    conditions: str = Field(default="", max_length=1000)
    limitations: str = Field(default="", max_length=1000)
    quote: str = Field(min_length=1, max_length=2000)
    state: State = "candidate"


class Edit(Draft):
    revision: int = Field(ge=1)


class Stored(Edit):
    id: str = Field(pattern=r"^[0-9a-f]{32}$")
    start_pos: int = Field(ge=0)
    fingerprint: str
    updated_at: str

    def check(self, body: str) -> None:
        datetime.fromisoformat(self.updated_at)
        if (body.find(self.quote) != self.start_pos or digest(body) != self.fingerprint):
            raise ValueError("source passage mismatch")


class KnowledgeUnit(Stored):
    source_id: str
    source_name: str
    article_title: str
    url: str
    disputed: bool = False
    outdated: bool = False
    needs_review: bool = False
    links: int = 0
    history_count: int = 0
    possible_conflict: bool = False


def digest(body: str) -> str:
    return sha256(body.encode()).hexdigest()


SELECT = (
    "SELECT " + ",".join("u." + col for col in COLUMNS.split(",")) +
    ",s.id,s.name,coalesce(nullif(i.title_zh,''),i.title_en),i.url,"
    "EXISTS(SELECT 1 FROM live_links WHERE (base=u.id OR peer=u.id) AND relation='conflict'),"
    "EXISTS(SELECT 1 FROM live_links WHERE base=u.id AND relation='replace'),"
    "EXISTS(SELECT 1 FROM unit_links l WHERE (l.base=u.id OR l.peer=u.id) "
    "AND NOT EXISTS(SELECT 1 FROM live_links v WHERE v.id=l.id)),"
    "(SELECT count(*) FROM live_links WHERE base=u.id OR peer=u.id),"
    "(SELECT count(*) FROM unit_history WHERE unit_id=u.id) "
    "FROM knowledge_units u JOIN items i ON u.item_id=i.id JOIN sources s ON i.source_id=s.id "
)


def unpack(row: tuple) -> KnowledgeUnit:
    fields = COLUMNS.split(",") + ["source_id", "source_name", "article_title", "url"]
    fields += ["disputed", "outdated", "needs_review", "links", "history_count"]
    values = dict(zip(fields, row, strict=True))
    for key in ("disputed", "outdated", "needs_review"):
        values[key] = bool(values[key])
    return KnowledgeUnit.model_validate(values)


VISIBLE = "NOT EXISTS(SELECT 1 FROM live_links WHERE peer=u.id AND relation='duplicate')"


class ProblemSummary(_CamelBase):
    problem: str
    confirmed: int
    candidates: int


async def problems() -> list[ProblemSummary]:
    rows = await get_read_db().execute_fetchall(
        "SELECT problem,sum(state='confirmed'),sum(state='candidate') FROM knowledge_units "
        f"u WHERE problem<>'' AND {VISIBLE} GROUP BY problem ORDER BY max(updated_at) DESC,problem"
    )
    return [ProblemSummary(problem=p, confirmed=c, candidates=n) for p, c, n in rows]


async def listing(q: str, kind: Kind | None, state: State | None, item_id: str | None,
                  limit: int, offset: int, problem: str | None = None) -> list[KnowledgeUnit]:
    filters, values = [VISIBLE], []
    for name, value in (("kind", kind), ("state", state), ("item_id", item_id), ("problem", problem)):
        if value is not None:
            filters.append(f"u.{name}=?")
            values.append(value)
    if q.strip():
        fields = ["title", "claim", "problem", "principle", "practice", "conditions", "limitations", "quote"]
        filters.append("(" + " OR ".join(f"instr(lower(u.{k}),lower(?))" for k in fields) + ")")
        values.extend([q.strip()] * len(fields))
    where = " WHERE " + " AND ".join(filters) if filters else ""
    rows = await get_read_db().execute_fetchall(
        SELECT + where + " ORDER BY u.updated_at DESC,u.id LIMIT ? OFFSET ?", (*values, limit, offset)
    )
    page = [unpack(row) for row in rows]
    await mark_conflicts(page)
    return page


async def mark_conflicts(page: list[KnowledgeUnit]) -> None:
    topics = sorted({u.problem for u in page if u.problem})
    if topics:
        # Include peers on other pages, even when a filter hides one side.
        db = get_read_db()
        peers = await db.execute_fetchall(
            "SELECT u.id,u.problem,u.conditions,u.claim FROM knowledge_units u WHERE " + VISIBLE +
            " AND u.problem IN (" + ",".join("?" for _ in topics) + ")", topics
        )
        marks = {}
        for other_id, question, conditions, claim in peers:
            for signature in conflict_keys(claim):
                key = (question, normalized(conditions), signature)
                marks.setdefault(key, []).append((other_id, normalized(claim)))
        resolved = set()
        if any(unit.links for unit in page):
            params = ",".join("?" for _ in page)
            ids = [unit.id for unit in page]
            resolved = {frozenset(pair) for pair in await db.execute_fetchall(
                f"SELECT base,peer FROM live_links WHERE base IN ({params}) OR peer IN ({params})", ids + ids
            )}
        for unit in page:
            unit.possible_conflict = any(
                other != unit.id and text != normalized(unit.claim) and frozenset((unit.id, other)) not in resolved
                for signature in conflict_keys(unit.claim)
                for other, text in marks.get((unit.problem, normalized(unit.conditions), signature), [])
            )


async def save(draft: Draft, uid: str | None = None) -> KnowledgeUnit:
    async with write_transaction() as tx:
        rows = await tx.execute_fetchall("SELECT content FROM items WHERE id=?", (draft.item_id,))
        if not rows:
            raise HTTPException(404, "article not found")
        body = rows[0][0] or ""
        pos = body.find(draft.quote)
        if pos < 0:
            raise HTTPException(422, "quote must be a verbatim passage")
        revision = 1
        if uid is not None:
            current = await tx.execute_fetchall(
                f"SELECT {COLUMNS} FROM knowledge_units WHERE id=?", (uid,)
            )
            if not current:
                raise HTTPException(404, "unit not found")
            old = Stored.model_validate(dict(zip(COLUMNS.split(","), current[0], strict=True)))
            if not isinstance(draft, Edit) or (old.revision, old.item_id, old.fingerprint) != (
                draft.revision, draft.item_id, digest(body)
            ):
                raise HTTPException(409, "stale revision or source")
            await tx.execute(
                "INSERT INTO unit_history VALUES (?,?,?)", (uid, old.revision, old.model_dump_json())
            )
            revision = draft.revision + 1
        uid = uid or uuid4().hex
        if await tx.execute_fetchall(
            "SELECT 1 FROM knowledge_units WHERE item_id=? AND quote=? AND claim=? AND id<>?",
            (draft.item_id, draft.quote, draft.claim, uid),
        ):
            raise HTTPException(409, "duplicate unit")
        values = {**draft.model_dump(), "id": uid, "start_pos": pos, "fingerprint": digest(body),
                  "updated_at": datetime.now(timezone.utc).isoformat(), "revision": revision}
        names = COLUMNS.split(",")
        if revision == 1:
            await tx.execute(
                f"INSERT INTO knowledge_units({COLUMNS}) VALUES ({','.join('?' for _ in names)})",
                tuple(values[k] for k in names),
            )
        else:
            await tx.execute(
                "UPDATE knowledge_units SET " + ",".join(f"{k}=?" for k in names[1:]) + " WHERE id=?",
                (*[values[k] for k in names[1:]], uid),
            )
        return unpack((await tx.execute_fetchall(SELECT + " WHERE u.id=?", (uid,)))[0])


async def delete(uid: str, revision: int) -> None:
    async with write_transaction() as tx:
        changed = await tx.execute("DELETE FROM knowledge_units WHERE id=? AND revision=?", (uid, revision))
        if not changed.rowcount:
            raise HTTPException(409, "unit changed or deleted")


Relation = Literal["duplicate", "support", "supplement", "conflict", "replace"]
LINK_COLUMNS = "id,base,peer,base_revision,peer_revision,relation"


class LinkRequest(_CamelBase):
    model_config = ConfigDict(extra="forbid", strict=True)
    peer: str
    base_revision: int = Field(ge=1)
    peer_revision: int = Field(ge=1)
    relation: Relation


class Link(LinkRequest):
    id: str = Field(pattern=r"^[0-9a-f]{32}$")
    base: str


class Comparison(_CamelBase):
    unit: KnowledgeUnit
    link: Link | None
    stale: bool
    suggestion: Literal["duplicate", "support", "conflict", "conditions", "related"]


class Review(_CamelBase):
    history: list[Stored]
    comparisons: list[Comparison]
    supporting_sources: int


def normalized(value: str) -> str:
    value = unicodedata.normalize("NFKC", value).casefold()
    return re.sub(r"[\s，。！？,!?;；]+", "", value)


def conflict_keys(claim: str) -> tuple[str, str]:
    # Compare only claims matching apart from negation or numerical values.
    text = re.sub(r"\b(?:not|never|cannot)\b", lambda m: "can" if m[0].lower() == "cannot" else "", claim, flags=re.I)
    positive = normalized(re.sub(r"不|未|并非", "", text))
    numbers = re.sub(r"\d+(?:\.\d+)?", "#", normalized(claim))
    return "polarity:" + positive, "numbers:" + numbers


def suggest(a: KnowledgeUnit, b: KnowledgeUnit) -> str:
    if normalized(a.conditions) != normalized(b.conditions):
        return "conditions"
    x, y = normalized(a.claim), normalized(b.claim)
    if x == y:
        return "duplicate" if a.fingerprint == b.fingerprint or normalized(a.quote) == normalized(b.quote) else "support"
    if set(conflict_keys(a.claim)).intersection(conflict_keys(b.claim)):
        return "conflict"
    return "related"


def parse_link(row: tuple) -> Link:
    return Link.model_validate(dict(zip(LINK_COLUMNS.split(","), row, strict=True)))


def validate_links(links: list[Link], versions: dict[str, Stored]) -> None:
    """Check active graph invariants on both local writes and backup imports."""
    hidden, busy, pairs, ids = set(), set(), set(), set()
    successors: dict[str, str] = {}
    for link in links:
        a, b = link.base, link.peer
        pair = frozenset((a, b))
        if a == b or pair in pairs or link.id in ids or a not in versions or b not in versions:
            raise ValueError("invalid unit pair")
        ids.add(link.id)
        pairs.add(pair)
        if (link.base_revision, link.peer_revision) != (versions[a].revision, versions[b].revision):
            continue
        if versions[a].problem != versions[b].problem:
            raise ValueError("different questions")
        if a in hidden or b in hidden or (link.relation == "duplicate" and b in busy):
            raise ValueError("nested merge")
        if link.relation == "duplicate":
            hidden.add(b)
        if link.relation == "replace":
            if a in successors:
                raise ValueError("already replaced")
            successors[a] = b
        busy.update((a, b))
    checked = set()
    for start in successors:
        path = set()
        while start in successors and start not in checked:
            if start in path:
                raise ValueError("replacement cycle")
            path.add(start)
            start = successors[start]
        checked.update(path)


async def connect(uid: str, request: LinkRequest) -> Link:
    link = Link(id=uuid4().hex, base=uid, **request.model_dump())
    async with write_transaction() as tx:
        rows = await tx.execute_fetchall(
            f"SELECT {COLUMNS} FROM knowledge_units WHERE problem=(SELECT problem FROM knowledge_units WHERE id=?)",
            (uid,),
        )
        versions = {row[0]: Stored.model_validate(dict(zip(COLUMNS.split(","), row, strict=True))) for row in rows}
        if (uid not in versions or link.peer not in versions or versions[uid].revision != link.base_revision
                or versions[link.peer].revision != link.peer_revision):
            raise HTTPException(409, "stale comparison")
        existing = await tx.execute_fetchall(
            f"SELECT {LINK_COLUMNS} FROM unit_links WHERE base IN "
            "(SELECT id FROM knowledge_units WHERE problem=?)", (versions[uid].problem,)
        )
        links = [parse_link(row) for row in existing if row[2] in versions]
        try:
            validate_links([*links, link], versions)
        except ValueError as e:
            raise HTTPException(409, str(e)) from e
        await tx.execute("INSERT INTO unit_links VALUES (?,?,?,?,?,?)",
                         (link.id, uid, link.peer, link.base_revision, link.peer_revision, link.relation))
    return link


async def disconnect(uid: str, link_id: str) -> None:
    async with write_transaction() as tx:
        cur = await tx.execute("DELETE FROM unit_links WHERE id=? AND (base=? OR peer=?)", (link_id, uid, uid))
        if not cur.rowcount:
            raise HTTPException(404, "missing link")


async def review(uid: str, revision: int) -> Review:
    db = get_read_db()
    rows = await db.execute_fetchall(SELECT + " WHERE u.id=?", (uid,))
    if not rows:
        raise HTTPException(404, "missing unit")
    base = unpack(rows[0])
    if base.revision != revision:
        raise HTTPException(409, "stale revision")
    history = await db.execute_fetchall(
        "SELECT snapshot FROM unit_history WHERE unit_id=? ORDER BY revision DESC", (uid,)
    )
    links = [parse_link(r) for r in await db.execute_fetchall(
        f"SELECT {LINK_COLUMNS} FROM unit_links WHERE base=? OR peer=?", (uid, uid)
    )]
    by_peer = {edge.peer if edge.base == uid else edge.base: edge for edge in links}
    peers = await db.execute_fetchall(
        SELECT + " WHERE u.id<>? AND ((u.problem=? AND " + VISIBLE + ") OR u.id IN "
        "(SELECT peer FROM unit_links WHERE base=? UNION SELECT base FROM unit_links WHERE peer=?)) "
        "ORDER BY u.updated_at DESC,u.id", (uid, base.problem, uid, uid),
    )
    comparisons = []
    sources, bodies, quotes = {base.source_id}, {base.fingerprint}, {normalized(base.quote)}
    for row in peers:
        other = unpack(row)
        edge = by_peer.get(other.id)
        stale = bool(edge and (edge.base_revision, edge.peer_revision) != (
            (base.revision, other.revision) if edge.base == uid else (other.revision, base.revision)
        ))
        if edge and not stale and edge.relation == "support":
            quote = normalized(other.quote)
            if other.fingerprint not in bodies and quote not in quotes:
                sources.add(other.source_id)
            bodies.add(other.fingerprint)
            quotes.add(quote)
        comparisons.append(Comparison(unit=other, link=edge, stale=stale, suggestion=suggest(base, other)))
    comparisons.sort(key=lambda c: (c.link is None, c.suggestion == "related", c.suggestion != "conflict"))
    return Review(history=[Stored.model_validate_json(row[0]) for row in history],
                  comparisons=comparisons, supporting_sources=len(sources))


async def restore(uid: str, target: int, revision: int) -> KnowledgeUnit:
    rows = await get_read_db().execute_fetchall(
        "SELECT snapshot FROM unit_history WHERE unit_id=? AND revision=?", (uid, target)
    )
    if not rows:
        raise HTTPException(404, "revision not found")
    old = Stored.model_validate_json(rows[0][0])
    draft = Edit(**old.model_dump(include=set(Draft.model_fields)), revision=revision)
    return await save(draft, uid)
