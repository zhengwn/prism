"""Revision-checked edits and proposals for admitted project records only."""

from datetime import datetime, timezone
from typing import Literal, Self
from uuid import uuid4

import aiosqlite
from fastapi import HTTPException
from pydantic import Field, model_validator

from prism_sidecar import agents
from prism_sidecar.store._tx import write_transaction


class Change(agents.Strict):
    revision: int = Field(ge=1)
    changes: dict[Literal["body", "attempts", "method", "result", "verification", "limitations"], agents.Text] = Field(
        min_length=1
    )

    @model_validator(mode="after")
    def safe(self) -> Self:
        if any(agents.RISK.search(value) for value in self.changes.values()):
            raise ValueError("redact sensitive content")
        return self

    def apply(self, item: agents.Submission) -> agents.Capture | agents.Experience:
        updated = type(item.content).model_validate({**item.content.model_dump(), **self.changes})
        if updated == item.content:
            raise ValueError("no change")
        return updated


class Suggestion(Change):
    record_id: agents.Key
    request_id: str = Field(pattern=r"^[a-zA-Z0-9_.:-]{1,120}$")


class Proposal(Suggestion):
    id: agents.Key
    agent_id: agents.Key
    author: agents.Label
    created_at: str
    state: agents.State = "pending"
    reviewed_at: str | None = None

    @model_validator(mode="after")
    def decision(self) -> Self:
        if (self.state == "pending") != (self.reviewed_at is None):
            raise ValueError("invalid proposal state")
        for value in (self.created_at, self.reviewed_at):
            if value is not None and datetime.fromisoformat(value).tzinfo is None:
                raise ValueError("missing time zone")
        return self


def verify(records: list, history: list, proposals: list) -> None:
    current = {row[0]: agents.Submission.model_validate_json(row[-1]) for row in records}
    requests = {(item.agent_id, item.content.request_id) for item in current.values()}
    versions = {(key, item.revision): item for key, item in current.items()}
    counts = dict.fromkeys(current, 1)
    for key, rev, raw in history:
        item = agents.Submission.model_validate_json(raw)
        if key not in current or type(rev) is not int or rev >= current[key].revision or (key, rev) in versions:
            raise ValueError("invalid record history")
        head = current[key]
        if (
            item.id != key
            or item.revision != rev
            or item.state != "accepted"
            or item.project_id != head.project_id
            or item.author != head.author
            or item.agent_id != head.agent_id
            or item.created_at != head.created_at
            or item.content.task != head.content.task
            or item.content.request_id != head.content.request_id
            or type(item.content) is not type(head.content)
            or item.mode != head.mode
            or item.reviewed_at != head.reviewed_at
        ):
            raise ValueError("history origin mismatch")
        versions[key, rev] = item
        counts[key] += 1
    if any(item.revision != counts[key] for key, item in current.items()):
        raise ValueError("missing revision")
    ids = set()
    accepted = set()
    for key, record, agent, request, raw in proposals:
        proposal = Proposal.model_validate_json(raw)
        base = versions.get((record, proposal.revision))
        if (
            key in ids
            or (agent, request) in requests
            or base is None
            or base.state != "accepted"
            or (proposal.id, proposal.record_id, proposal.agent_id, proposal.request_id)
            != (key, record, agent, request)
        ):
            raise ValueError("invalid proposal")
        ids.add(key)
        requests.add((agent, request))
        content = proposal.apply(base)
        if proposal.state == "accepted":
            result = versions.get((record, proposal.revision + 1))
            if not result or result.proposal_id != key or result.content != content:
                raise ValueError("proposal result mismatch")
            accepted.add((record, result.revision, key))
    if accepted != {(item.id, item.revision, item.proposal_id) for item in versions.values() if item.proposal_id}:
        raise ValueError("unknown proposal")


async def _current(tx: aiosqlite.Connection, key: str, grant: agents.Grant | None = None) -> agents.Submission:
    project = grant.project_id if grant else None
    rows = await tx.execute_fetchall(
        """SELECT snapshot FROM agent_records WHERE id=?
        AND (? IS NULL OR project_id=?) AND json_extract(snapshot,'$.state')='accepted'""",
        (key, project, project),
    )
    if not rows:
        if grant:
            raise agents.Denied("Record unavailable")
        raise HTTPException(404, "record unavailable")
    return agents.Submission.model_validate_json(rows[0][0])


async def knowledge(token: str, key: str, revision: int | None) -> dict:
    async with write_transaction() as tx:
        grant = await agents.authorize(tx, token)
        head = await _current(tx, key, grant)
        item = head
        if revision is not None and revision != head.revision:
            rows = await tx.execute_fetchall(
                "SELECT snapshot FROM agent_history WHERE record_id=? AND revision=?", (key, revision)
            )
            if not rows:
                raise agents.Denied("Record unavailable")
            item = agents.Submission.model_validate_json(rows[0][0])
        return {"record": item.model_dump(by_alias=True), "currentRevision": head.revision}


async def propose(token: str, request: Suggestion) -> dict:
    async with write_transaction() as tx:
        grant = await agents.authorize(tx, token)
        if grant.mode == "read" or not grant.can_suggest:
            raise agents.Denied("Suggestions not authorized")
        head = await _current(tx, request.record_id, grant)
        identity = (grant.id, request.request_id)
        if agents.RISK.search(request.request_id) or await tx.execute_fetchall(
            "SELECT 1 FROM agent_records WHERE agent_id=? AND request_id=?", identity
        ):
            raise agents.Denied("Invalid or reused request ID")
        rows = await tx.execute_fetchall(
            "SELECT snapshot FROM agent_proposals WHERE agent_id=? AND request_id=?", identity
        )
        if rows:
            proposal = Proposal.model_validate_json(rows[0][0])
            if proposal.model_dump(include=set(Suggestion.model_fields)) != request.model_dump():
                raise agents.Denied("Request ID already used with different content")
        else:
            if head.revision != request.revision:
                return {"state": "conflict", "current": head.model_dump(by_alias=True)}
            request.apply(head)
            proposal = Proposal(
                **request.model_dump(),
                id=uuid4().hex,
                agent_id=grant.id,
                author=grant.name,
                created_at=datetime.now(timezone.utc).isoformat(),
            )
            await tx.execute(
                "INSERT INTO agent_proposals VALUES (?,?,?,?,?)",
                (proposal.id, head.id, *identity, proposal.model_dump_json()),
            )
        return {"proposalId": proposal.id, "state": proposal.state, "revision": proposal.revision}


class Details(agents.Strict):
    history: list[agents.Submission]
    proposals: list[Proposal]


async def details(key: str) -> Details:
    async with write_transaction() as tx:
        head = await _current(tx, key)
        history = await tx.execute_fetchall(
            "SELECT snapshot FROM agent_history WHERE record_id=? ORDER BY revision DESC", (key,)
        )
        proposals = await tx.execute_fetchall(
            "SELECT snapshot FROM agent_proposals WHERE record_id=? ORDER BY rowid DESC", (key,)
        )
        return Details(
            history=[head, *[agents.Submission.model_validate_json(r[0]) for r in history]],
            proposals=[Proposal.model_validate_json(r[0]) for r in proposals],
        )


async def _append(
    tx: aiosqlite.Connection, item: agents.Submission, change: Change, proposal_id: str | None = None
) -> agents.Submission:
    if change.revision != item.revision:
        raise HTTPException(409, item.model_dump(by_alias=True))
    try:
        content = change.apply(item)
    except ValueError as exc:
        raise HTTPException(422, "invalid or unchanged content") from exc
    await tx.execute("INSERT INTO agent_history VALUES (?,?,?)", (item.id, item.revision, item.model_dump_json()))
    item.content = content
    item.revision += 1
    item.edited_at = datetime.now(timezone.utc).isoformat()
    item.proposal_id = proposal_id
    item.confirmed_at = None
    await tx.execute("UPDATE agent_records SET snapshot=? WHERE id=?", (item.model_dump_json(), item.id))
    return item


async def edit(key: str, change: Change) -> agents.Submission:
    async with write_transaction() as tx:
        return await _append(tx, await _current(tx, key), change)


async def decide(key: str, action: Literal["accept", "reject"]) -> Proposal:
    async with write_transaction() as tx:
        rows = await tx.execute_fetchall("SELECT snapshot FROM agent_proposals WHERE id=?", (key,))
        if not rows:
            raise HTTPException(404, "proposal unavailable")
        proposal = Proposal.model_validate_json(rows[0][0])
        if proposal.state != "pending":
            raise HTTPException(409, "already reviewed")
        if action == "accept":
            await _append(tx, await _current(tx, proposal.record_id), proposal, proposal.id)
        proposal.state = "accepted" if action == "accept" else "rejected"
        proposal.reviewed_at = datetime.now(timezone.utc).isoformat()
        await tx.execute("UPDATE agent_proposals SET snapshot=? WHERE id=?", (proposal.model_dump_json(), key))
        return proposal
