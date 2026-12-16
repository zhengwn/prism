"""Local event grouping and day-by-day, source-backed briefings.

Each item belongs to one event and one publication day. Corrections move
memberships, never items. Automatic matching only runs for unassigned items.
"""

from __future__ import annotations

import json
import re
import unicodedata
from datetime import date, datetime, timezone
from functools import lru_cache
from typing import Literal

import aiosqlite
from pydantic import Field

from prism_sidecar.db import get_read_db
from prism_sidecar.models import _CamelBase
from prism_sidecar.store._shared import _new_id
from prism_sidecar.store._tx import write_transaction


class Citation(_CamelBase):
    item_id: str
    source_id: str
    source_name: str
    published_at: datetime
    url: str
    title: str
    title_zh: str | None
    summary_zh: str | None


class Change(_CamelBase):
    text: str
    item_ids: list[str]


class Event(_CamelBase):
    event_id: str
    first_day: date
    kind: Literal["new", "update", "timeline"]
    muted: bool
    topics: list[str]
    articles: list[Citation]
    changes: list[Change] = Field(default_factory=list)


class Feed(_CamelBase):
    day: date | None
    events: list[Event]
    total: int
    topics: list[str]


class Edition(_CamelBase):
    day: date
    count: int


class Edit(_CamelBase):
    action: Literal["merge", "split", "mute", "unmute"]
    event_id: str
    target_id: str | None = None
    item_ids: list[str] = Field(default_factory=list, max_length=1000)


class Follow(_CamelBase):
    topic: str = Field(min_length=1, max_length=60)
    following: bool


_WINDOW = 7 * 86400
_STOP = set(
    "a an the to with for of from and on by at in its is new ai model models llm "
    "releases release launches launch introduces introducing announced announces "
    "announcement unveils available now open source update updated version "
    "first review benchmark benchmarks testing tested results how what why this that".split()
)
_VARIANTS = set("mini nano pro max ultra flash lite plus opus sonnet haiku preview".split())


def normalize(text: str) -> str:
    return unicodedata.normalize("NFKC", text).casefold()


@lru_cache(maxsize=4096)
def _features(title: str) -> tuple[frozenset[str], tuple[str, ...], frozenset[str]]:
    text = normalize(title)
    # Retain digits in product names as version evidence, ignoring dates,
    # benchmark percentages and parameter counts.
    text = re.sub(r"\b20\d\d[-/]\d+[-/]\d+|\d+(?:\.\d+)?\s*(?:%|[bk]b?\b|亿)", " ", text)
    versions = tuple(sorted({v.removesuffix(".0") for v in re.findall(r"\d+(?:\.\d+)*", text)}))
    words = set(re.findall(r"[a-z]{2,}", text)) - _STOP
    # Han bigrams preserve entity overlap even without word boundaries.
    for run in re.findall(r"[一-鿿]+", text):
        words.update(run[i : i + 2] for i in range(len(run) - 1))
    words -= {"发布", "推出", "模型", "正式", "新版", "开源", "实测", "更新", "首发", "宣布", "上线"}
    return frozenset(words), versions, frozenset(words & _VARIANTS)


@lru_cache(maxsize=4096)
def _products(title: str) -> frozenset[str]:
    # Bind a version to its product. A shared publisher and release
    # number alone cannot join "Acme Atlas 2" and "Acme Orion 2".
    names = re.findall(r"([a-z]{2,})[- ]*v?\d+(?:\.\d+)*([a-z]?)\b", normalize(title))
    return frozenset(name + suffix for name, suffix in names if name not in _STOP)


def _score(left: str, right: str) -> float:
    if normalize(left).strip() == normalize(right).strip() and len(left.strip()) >= 6:
        return 2
    a, av, variants = _features(left)
    b, bv, others = _features(right)
    if av != bv or variants != others or not a or not b:
        return 0
    if av and _products(left) and _products(right) and _products(left).isdisjoint(_products(right)):
        return 0
    common = (a & b) - _VARIANTS
    if not common:
        return 0
    similarity = len(a & b) / len(a | b)
    if av and (len(common) >= 2 or any(len(w) >= 3 or not w.isascii() for w in common)):
        # A vendor alone is insufficient evidence of the same product.
        if common <= {"openai", "google", "meta", "microsoft", "anthropic", "apple"}:
            return 0
        if min(len(a), len(b)) == 1 or similarity >= 0.32:
            return 1 + similarity
    if len(common) >= 2 and similarity >= 0.65:
        return similarity
    return 0


def _terms(title: str) -> list[str]:
    title = title[:512]
    words, _, _ = _features(title)
    # Also match identical headlines containing no usable words.
    return ["=" + normalize(title).strip(), *sorted(words)[:48]]


async def index_terms(tx: aiosqlite.Connection, item_id: str, title: str, stamp: int) -> None:
    await tx.executemany(
        "INSERT INTO event_terms(item_id,term,stamp) VALUES (?,?,?)", [(item_id, term, stamp) for term in _terms(title)]
    )


async def assign(tx: aiosqlite.Connection, item_id: str, title: str, published: datetime) -> None:
    if published.tzinfo is None:
        published = published.replace(tzinfo=timezone.utc)
    day = published.astimezone().date().isoformat()
    stamp = int(published.timestamp())
    terms = _terms(title)
    placeholders = ",".join("?" for _ in terms)
    candidates = await tx.execute_fetchall(
        "SELECT m.event_id,i.title_en FROM event_terms t JOIN event_items m ON m.item_id=t.item_id "
        "JOIN items i ON i.id=m.item_id "
        f"WHERE t.term IN ({placeholders}) AND t.stamp BETWEEN ? AND ? "
        "GROUP BY t.item_id ORDER BY count(*) DESC,abs(t.stamp-?),t.item_id LIMIT 100",
        (*terms, stamp - _WINDOW, stamp + _WINDOW, stamp),
    )
    event_id = None
    best = 0.0
    for candidate, other in candidates:
        score = _score(title[:512], other[:512])
        if score > best:
            best, event_id = score, candidate
            if score == 2:
                break
    if event_id is None:
        event_id = _new_id("evt")
        await tx.execute("INSERT INTO events(id) VALUES (?)", (event_id,))
    await tx.execute("INSERT OR IGNORE INTO daily_briefs(day) VALUES (?)", (day,))
    await tx.execute(
        "INSERT INTO event_items(item_id,event_id,day,stamp) VALUES (?,?,?,?)", (item_id, event_id, day, stamp)
    )
    await index_terms(tx, item_id, title, stamp)


async def backfill(tx: aiosqlite.Connection) -> None:
    async with tx.execute(
        "SELECT id,title_en,published_at FROM items WHERE NOT EXISTS "
        "(SELECT 1 FROM event_items WHERE item_id=items.id) ORDER BY published_at,id"
    ) as rows:
        async for item_id, title, published in rows:
            await assign(tx, item_id, title, datetime.fromisoformat(published))


async def generate(day: date) -> None:
    # Membership and edition are inserted atomically with raw items. An
    # explicit request also records days without any new publications.
    async with write_transaction() as tx:
        await tx.execute("INSERT OR IGNORE INTO daily_briefs(day) VALUES (?)", (day.isoformat(),))


async def editions() -> list[Edition]:
    rows = await get_read_db().execute_fetchall(
        "SELECT b.day,count(DISTINCT CASE WHEN e.muted=0 THEN m.event_id END) "
        "FROM daily_briefs b LEFT JOIN event_items m ON m.day=b.day "
        "LEFT JOIN events e ON e.id=m.event_id GROUP BY b.day ORDER BY b.day DESC"
    )
    return [Edition(day=d, count=n) for d, n in rows]


async def feed(
    *,
    day: date | None = None,
    event_id: str | None = None,
    include_muted: bool = False,
    limit: int = 50,
    offset: int = 0,
    q: str = "",
    interest: bool = True,
) -> Feed:
    """Read only. Date filtering happens before rendering changes and ranking."""
    db = get_read_db()
    topics = [r[0] for r in await db.execute_fetchall("SELECT topic FROM followed_topics ORDER BY topic")]
    where, args = [], []
    if day is not None:
        where.append("m.day=?")
        args.append(day.isoformat())
    if event_id is not None:
        where.append("m.event_id=COALESCE((SELECT merged_into FROM events WHERE id=?),?)")
        args.extend([event_id, event_id])
    if not include_muted:
        where.append("e.muted=0")
    condition = " WHERE " + " AND ".join(where) if where else ""
    # Rank event IDs before hydrating articles. This avoids loading every
    # historical AI summary just to display the first page. A matching
    # article selects its whole group, preserving all its citations.
    needle = normalize(q.strip())
    matches: dict[str, set[str]] = {}
    ordered: dict[str, None] = {}
    tables = " FROM event_items m JOIN events e ON e.id=m.event_id "
    if needle or topics:
        rows = await db.execute_fetchall(
            "SELECT e.id,i.title_en,i.title_zh,s.name,i.tags_zh,"
            "(SELECT group_concat(tag,' ') FROM item_tags WHERE item_id=i.id)"
            + tables
            + "JOIN items i ON i.id=m.item_id JOIN sources s ON s.id=i.source_id"
            + condition
            + " ORDER BY m.stamp DESC,i.id",
            args,
        )
        for eid, title, zh, source, tags, labels in rows:
            text = normalize(" ".join([title, zh or "", source, " ".join(json.loads(tags or "[]")), labels or ""]))
            if needle in text:
                ordered[eid] = None
            matches.setdefault(eid, set()).update(topic for topic in topics if topic in text)
    else:
        rows = await db.execute_fetchall(
            "SELECT e.id" + tables + condition + " GROUP BY e.id ORDER BY MAX(m.stamp) DESC,e.id", args
        )
        ordered = {r[0]: None for r in rows}
    ids = list(ordered)
    if interest and topics:
        ids.sort(key=lambda eid: -len(matches[eid]))
    page = ids[offset : offset + limit]
    grouped: dict[str, Event] = {}
    if page:
        where.append("e.id IN (" + ",".join("?" for _ in page) + ")")
        rows = await db.execute_fetchall(
            "SELECT e.id,e.muted,(SELECT MIN(day) FROM event_items WHERE event_id=e.id),"
            "i.id,s.id,s.name,i.published_at,i.url,i.title_en,i.title_zh,i.summary_zh"
            + tables
            + "JOIN items i ON i.id=m.item_id JOIN sources s ON s.id=i.source_id WHERE "
            + " AND ".join(where)
            + " ORDER BY m.stamp DESC,i.id",
            [*args, *page],
        )
        for eid, muted, first, iid, sid, source, published, url, title, zh, summary in rows:
            if eid not in grouped:
                grouped[eid] = Event(
                    event_id=eid,
                    first_day=first,
                    muted=muted,
                    topics=sorted(matches.get(eid, set())),
                    kind="timeline" if day is None else ("new" if first == day.isoformat() else "update"),
                    articles=[],
                )
            grouped[eid].articles.append(
                Citation(
                    item_id=iid,
                    source_id=sid,
                    source_name=source,
                    published_at=published,
                    url=url,
                    title=title,
                    title_zh=zh,
                    summary_zh=summary,
                )
            )
    if day is not None and grouped:
        # Only surface evidence from the requested date. Deduplicate the
        # distilled highlights across reports and drop verbatim repeats
        # from earlier editions. All article links remain available.
        seen: dict[str, set[str]] = {}
        if any(event.kind == "update" for event in grouped.values()):
            prior = await db.execute_fetchall(
                "SELECT m.event_id,i.summary_zh FROM event_items m JOIN items i ON i.id=m.item_id "
                "WHERE m.day<? AND m.event_id IN (" + ",".join("?" for _ in page) + ") "
                "AND i.summary_zh IS NOT NULL",
                [day.isoformat(), *page],
            )
            for eid, summary in prior:
                seen.setdefault(eid, set()).add(normalize(summary.strip()))
        for eid, event in grouped.items():
            highlights: dict[str, Change] = {}
            for article in event.articles:
                text = (article.summary_zh or "").strip()
                key = normalize(text)
                if text and key not in seen.get(eid, set()):
                    highlights.setdefault(key, Change(text=text, item_ids=[])).item_ids.append(article.item_id)
            event.changes = list(highlights.values())
    return Feed(day=day, events=[grouped[eid] for eid in page if eid in grouped], total=len(ids), topics=topics)


async def follow(cmd: Follow) -> None:
    topic = normalize(cmd.topic.strip())
    if not topic or len(topic) > 60 or not topic.isprintable():
        raise ValueError("invalid topic")
    async with write_transaction() as tx:
        await tx.execute(
            "INSERT OR IGNORE INTO followed_topics(topic) VALUES (?)"
            if cmd.following
            else "DELETE FROM followed_topics WHERE topic=?",
            (topic,),
        )


async def edit(cmd: Edit) -> str:
    async with write_transaction() as tx:

        async def require(eid: str | None) -> None:
            if not await tx.execute_fetchall("SELECT 1 FROM event_items WHERE event_id=? LIMIT 1", (eid,)):
                raise ValueError("event not found")

        await require(cmd.event_id)
        if cmd.action in ("mute", "unmute"):
            await tx.execute("UPDATE events SET muted=? WHERE id=?", (cmd.action == "mute", cmd.event_id))
            return cmd.event_id

        rows = await tx.execute_fetchall("SELECT item_id FROM event_items WHERE event_id=?", (cmd.event_id,))
        members = {r[0] for r in rows}
        if cmd.action == "merge":
            await require(cmd.target_id)
            if not cmd.target_id or cmd.target_id == cmd.event_id:
                raise ValueError("invalid merge")
            target = cmd.target_id
            # Maintain one-hop aliases so existing MCP bookmarks keep working.
            await tx.execute(
                "UPDATE events SET merged_into=? WHERE id=? OR merged_into=?", (target, cmd.event_id, cmd.event_id)
            )
        else:
            selected = set(cmd.item_ids)
            if not selected or not selected < members:
                raise ValueError("split requires a proper subset")
            members = selected
            target = _new_id("evt")
            await tx.execute(
                "INSERT INTO events(id,muted) SELECT ?,muted FROM events WHERE id=?", (target, cmd.event_id)
            )
        await tx.executemany("UPDATE event_items SET event_id=? WHERE item_id=?", [(target, item) for item in members])
        await tx.executemany(
            "INSERT INTO event_edits(action,item_id,from_id,to_id) VALUES (?,?,?,?)",
            [(cmd.action, item, cmd.event_id, target) for item in sorted(members)],
        )
        return target
