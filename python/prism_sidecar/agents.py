"""Project-scoped Agent submissions. No access to articles or private notes."""

import hashlib
import re
import secrets
from datetime import datetime, timezone
from typing import Annotated, Literal, Self
from uuid import uuid4

import aiosqlite
from fastapi import HTTPException
from pydantic import ConfigDict, Field, model_validator

from prism_sidecar.db import get_read_db
from prism_sidecar.models import _CamelBase
from prism_sidecar.store._tx import write_transaction

Mode = Literal["read", "pending", "direct"]
State = Literal["pending", "accepted", "rejected"]
Key = Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
Label = Annotated[str, Field(pattern=r"\S", max_length=100)]
Text = Annotated[str, Field(max_length=10000)]
Required = Annotated[str, Field(pattern=r"\S", max_length=10000)]
TOKEN_ENV = "PRISM_AGENT_TOKEN"
RISK = re.compile(
    r"(?i)(?:\b(?:sk-|gh[pousr]_|github_pat_|prism_agent_|AKIA|xox[baprs]-)[\w-]{8,}"
    r"|-----BEGIN [A-Z ]*PRIVATE KEY|\bbearer\s+\S+"
    r"|(?:api[_-]?key|access[_-]?token|password|secret|authorization|cookie|token|密码|密钥)\s*[\"']?\s*[:=]\s*\S"
    r"|https?://[^/\s]+:[^/\s]+@|[\w.+-]{1,64}@[\w.-]{1,255}\.[a-z]{2,}|(?<!\d)1[3-9]\d{9}(?!\d))"
)


class Strict(_CamelBase):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)


class Project(Strict):
    id: Key
    name: Label


class GrantRequest(Strict):
    name: Label
    mode: Mode
    can_suggest: bool = False
    project_id: Key | None = None
    new_project: Label | None = None

    @model_validator(mode="after")
    def one_project(self) -> Self:
        if self.mode == "read" and self.can_suggest:
            raise ValueError("read-only connections cannot propose changes")
        if bool(self.project_id) == bool(self.new_project):
            raise ValueError("choose one project")
        return self


class Grant(Strict):
    id: Key
    name: Label
    project_id: Key
    mode: Mode
    can_suggest: bool = False


class Access(Strict):
    grants: list[Grant]
    projects: list[Project]


class Issued(Strict):
    grant: Grant
    token: str


class Capture(Strict):
    request_id: str = Field(pattern=r"^[a-zA-Z0-9_.:-]{1,120}$")
    task: Label
    body: Required


class Experience(Capture):
    attempts: Text = ""
    method: Required
    result: Required
    verification: Required
    limitations: Text = ""


class Submission(Strict):
    id: Key
    project_id: Key
    agent_id: Key
    author: Label
    content: Experience | Capture
    mode: Literal["direct", "pending"]
    created_at: str
    state: State
    reviewed_at: str | None = None
    confirmed_at: str | None = None
    revision: int = Field(default=1, ge=1)
    edited_at: str | None = None
    proposal_id: Key | None = None

    @model_validator(mode="after")
    def valid_review(self) -> Self:
        if self.mode == "direct":
            if self.state != "accepted" or self.reviewed_at is not None:
                raise ValueError("invalid direct submission")
        elif (self.state == "pending") != (self.reviewed_at is None):
            raise ValueError("invalid decision")
        if self.confirmed_at is not None and self.state != "accepted":
            raise ValueError("invalid confirmation")
        if self.revision == 1:
            if self.edited_at or self.proposal_id:
                raise ValueError("unexpected revision metadata")
        elif self.state != "accepted" or not self.edited_at:
            raise ValueError("invalid revision")
        for stamp in (self.created_at, self.reviewed_at, self.confirmed_at, self.edited_at):
            if stamp is not None and datetime.fromisoformat(stamp).tzinfo is None:
                raise ValueError("missing timezone")
        return self


def verify(projects: list, rows: list) -> None:
    ids, names, records, requests = set(), set(), set(), set()
    for key, name in projects:
        Project(id=key, name=name)
        if key in ids or name in names:
            raise ValueError("duplicate project")
        ids.add(key)
        names.add(name)
    for key, project, agent, request, raw in rows:
        item = Submission.model_validate_json(raw)
        identity = (project, agent, request)
        if (
            project not in ids
            or key in records
            or identity in requests
            or key != item.id
            or identity != (item.project_id, item.agent_id, item.content.request_id)
        ):
            raise ValueError("invalid submission")
        records.add(key)
        requests.add(identity)


async def access() -> Access:
    db = get_read_db()
    projects = await db.execute_fetchall("SELECT id,name FROM agent_projects ORDER BY name")
    grants = await db.execute_fetchall("SELECT id,name,project_id,mode,can_suggest FROM agent_grants ORDER BY name")
    return Access(
        projects=[Project(id=k, name=n) for k, n in projects],
        grants=[Grant(id=k, name=n, project_id=p, mode=m, can_suggest=s == 1) for k, n, p, m, s in grants],
    )


def digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


async def issue(request: GrantRequest) -> Issued:
    token = "prism_agent_" + secrets.token_urlsafe(32)
    async with write_transaction() as tx:
        project = request.project_id
        if request.new_project:
            project = uuid4().hex
            try:
                await tx.execute("INSERT INTO agent_projects VALUES (?,?)", (project, request.new_project.strip()))
            except aiosqlite.IntegrityError as exc:
                raise HTTPException(409, "project already exists") from exc
        elif not await tx.execute_fetchall("SELECT 1 FROM agent_projects WHERE id=?", (project,)):
            raise HTTPException(404, "project not found")
        grant = Grant(
            id=uuid4().hex,
            name=request.name.strip(),
            project_id=project,
            mode=request.mode,
            can_suggest=request.can_suggest,
        )
        await tx.execute(
            "INSERT INTO agent_grants VALUES (?,?,?,?,?,?)",
            (grant.id, grant.name, project, grant.mode, digest(token), grant.can_suggest),
        )
    return Issued(grant=grant, token=token)


async def revoke(key: str) -> None:
    async with write_transaction() as tx:
        await tx.execute("DELETE FROM agent_grants WHERE id=?", (key,))


class Denied(Exception):
    """Only constant, non-sensitive messages may reach the client."""


async def authorize(tx: aiosqlite.Connection, token: str) -> Grant:
    rows = await tx.execute_fetchall(
        "SELECT id,name,project_id,mode,can_suggest FROM agent_grants WHERE digest=?", (digest(token),)
    )
    if not rows:
        raise Denied("Connection unavailable")
    key, name, project, mode, suggest = rows[0]
    return Grant(id=key, name=name, project_id=project, mode=mode, can_suggest=suggest == 1)


async def submit(token: str, content: Capture | Experience) -> dict:
    async with write_transaction() as tx:
        grant = await authorize(tx, token)
        if grant.mode == "read":
            raise Denied("Read-only connection")
        if any(RISK.search(value) for value in content.model_dump().values()):
            raise Denied("Remove credentials or personal identifiers before submitting")
        identity = (grant.project_id, grant.id, content.request_id)
        if await tx.execute_fetchall("SELECT 1 FROM agent_proposals WHERE agent_id=? AND request_id=?", identity[1:]):
            raise Denied("Request ID already used")
        rows = await tx.execute_fetchall(
            "SELECT snapshot FROM agent_records WHERE project_id=? AND agent_id=? AND request_id=?", identity
        )
        if rows:
            record = Submission.model_validate_json(rows[0][0])
            original = record
            if record.revision > 1:
                first = await tx.execute_fetchall(
                    "SELECT snapshot FROM agent_history WHERE record_id=? AND revision=1", (record.id,)
                )
                original = Submission.model_validate_json(first[0][0])
            if original.content != content:
                raise Denied("Request ID already used with different content")
        else:
            record = Submission(
                id=uuid4().hex,
                project_id=grant.project_id,
                agent_id=grant.id,
                author=grant.name,
                content=content,
                mode=grant.mode,
                created_at=datetime.now(timezone.utc).isoformat(),
                state="accepted" if grant.mode == "direct" else "pending",
            )
            await tx.execute(
                "INSERT INTO agent_records VALUES (?,?,?,?,?)", (record.id, *identity, record.model_dump_json())
            )
        return {"id": record.id, "state": record.state, "revision": record.revision}


async def _read(
    db: aiosqlite.Connection, project: str | None, state: State, q: str, offset: int, limit: int
) -> list[Submission]:
    sql = """SELECT snapshot FROM agent_records
        WHERE (? IS NULL OR project_id=?) AND json_extract(snapshot,'$.state')=?"""
    params = (project, project, state)
    if q:
        from prism_sidecar.project_context import ranked

        rows = await db.execute_fetchall(sql, params)
        return ranked(rows, q, literal=True)[offset : offset + limit]
    rows = await db.execute_fetchall(
        sql
        + """
        ORDER BY coalesce(json_extract(snapshot,'$.edited_at'),json_extract(snapshot,'$.created_at')) DESC,id LIMIT ? OFFSET ?
    """,
        (*params, limit, offset),
    )
    return [Submission.model_validate_json(row[0]) for row in rows]


class DesktopRecord(Submission):
    pending_proposals: int = 0


async def listing(state: State, q: str, offset: int, limit: int) -> list[DesktopRecord]:
    db = get_read_db()
    items = await _read(db, None, state, q, offset, limit)
    if not items:
        return []
    placeholders = ",".join("?" for _ in items)
    counts = dict(
        await db.execute_fetchall(
            f"""SELECT record_id,count(*) FROM agent_proposals
        WHERE record_id IN ({placeholders}) AND json_extract(snapshot,'$.state')='pending'
        GROUP BY record_id""",
            [item.id for item in items],
        )
    )
    return [DesktopRecord(**item.model_dump(), pending_proposals=counts.get(item.id, 0)) for item in items]


async def project_records(token: str, q: str, offset: int, limit: int) -> list[Submission]:
    # Bind scope and rows to the same transaction, including across backup restore.
    async with write_transaction() as tx:
        grant = await authorize(tx, token)
        return await _read(tx, grant.project_id, "accepted", q, offset, limit)


async def review(key: str, action: Literal["accept", "reject", "confirm"], revision: int = 1) -> Submission:
    async with write_transaction() as tx:
        rows = await tx.execute_fetchall("SELECT snapshot FROM agent_records WHERE id=?", (key,))
        if not rows:
            raise HTTPException(404, "record not found")
        item = Submission.model_validate_json(rows[0][0])
        now = datetime.now(timezone.utc).isoformat()
        if item.revision != revision:
            raise HTTPException(409, item.model_dump(by_alias=True))
        if action == "confirm" and item.state == "accepted" and not item.confirmed_at:
            item.confirmed_at = now
        elif action in ("accept", "reject") and item.state == "pending":
            item.state = "accepted" if action == "accept" else "rejected"
            item.reviewed_at = now
        else:
            raise HTTPException(409, "review state changed")
        await tx.execute("UPDATE agent_records SET snapshot=? WHERE id=?", (item.model_dump_json(), key))
        return item
