"""Private, append-only self reports. Never indexed as article evidence."""

from datetime import datetime, timezone
from typing import Literal
from uuid import uuid4

from fastapi import HTTPException
from pydantic import ConfigDict, Field, JsonValue, field_validator

from prism_sidecar.db import get_read_db
from prism_sidecar.models import _CamelBase
from prism_sidecar.store._tx import write_transaction


class Material(_CamelBase):
    """User-supplied context, not a verified article quotation."""

    model_config = ConfigDict(extra="forbid", strict=True)
    kind: Literal["task", "conversation", "memo"]
    source: str = Field(pattern=r"\S", max_length=500)
    text: str = Field(pattern=r"\S", max_length=100000)


class Fields(_CamelBase):
    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    title: str = Field(default="", max_length=200)
    problem: str = ""
    project: str = ""
    tags: list[str] = Field(default_factory=list)
    practice: str = ""
    conditions: str = ""
    result: str = ""
    materials: list[Material] = Field(default_factory=list)
    extensions: dict[str, JsonValue] = Field(default_factory=dict)


class NoteDraft(Fields):
    body: str = Field(pattern=r"\S", max_length=500000)


class NoteEdit(NoteDraft):
    revision: int = Field(ge=1)


class Note(NoteEdit):
    id: str = Field(pattern=r"^[0-9a-f]{32}$")
    author: Literal["user"]
    created_at: str
    updated_at: str

    @field_validator("created_at", "updated_at")
    @classmethod
    def timestamp(cls, value: str) -> str:
        if datetime.fromisoformat(value).tzinfo is None:
            raise ValueError("missing time zone")
        return value


def verify(rows: list) -> None:
    if any(len(row) != 3 for row in rows):
        raise ValueError("invalid note row")
    counts: dict[str, int] = {}
    origins: dict[str, str] = {}
    for key, rev, snapshot in sorted(rows, key=lambda row: (str(row[0]), row[1])):
        note = Note.model_validate_json(snapshot)
        if (
            type(rev) is not int
            or (key, rev) != (note.id, note.revision)
            or rev != counts.get(key, 0) + 1
            or origins.setdefault(key, note.updated_at) != note.created_at
        ):
            raise ValueError("invalid note history")
        counts[key] = rev


async def listing(q: str, limit: int, offset: int) -> list[Note]:
    # Search only current content. Literal substring matching also handles short CJK terms.
    rows = await get_read_db().execute_fetchall(
        """
        SELECT snapshot FROM note_revisions n
        WHERE revision=(SELECT max(revision) FROM note_revisions WHERE id=n.id)
        AND (?='' OR EXISTS (
            SELECT 1 FROM json_tree(n.snapshot)
            WHERE type='text' AND key NOT IN ('id','author','created_at','updated_at')
            AND instr(lower(value), lower(?))>0))
        ORDER BY json_extract(snapshot,'$.updated_at') DESC,id LIMIT ? OFFSET ?
    """,
        (q, q, limit, offset),
    )
    return [Note.model_validate_json(row[0]) for row in rows]


async def history(key: str) -> list[Note]:
    rows = await get_read_db().execute_fetchall(
        "SELECT snapshot FROM note_revisions WHERE id=? ORDER BY revision DESC", (key,)
    )
    if not rows:
        raise HTTPException(404, "note not found")
    return [Note.model_validate_json(row[0]) for row in rows]


async def save(
    draft: NoteDraft | None = None, key: str | None = None, revision: int = 0, target: int | None = None
) -> Note:
    async with write_transaction() as tx:
        now = datetime.now(timezone.utc).isoformat()
        created = now
        if key is not None:
            rows = await tx.execute_fetchall(
                "SELECT snapshot FROM note_revisions WHERE id=? ORDER BY revision DESC LIMIT 1", (key,)
            )
            if not rows:
                raise HTTPException(404, "note not found")
            current = Note.model_validate_json(rows[0][0])
            if current.revision != revision:
                raise HTTPException(409, current.model_dump(by_alias=True))
            created = current.created_at
            if target is not None:
                if not 1 <= target < revision:
                    raise HTTPException(404, "unknown previous revision")
                rows = await tx.execute_fetchall(
                    "SELECT snapshot FROM note_revisions WHERE id=? AND revision=?", (key, target)
                )
                draft = Note.model_validate_json(rows[0][0])
            elif draft is not None:
                # Omitted fields survive a body-only update.
                draft = current.model_copy(
                    update={k: getattr(draft, k) for k in draft.model_fields_set if k != "revision"}
                )
        assert draft is not None
        note = Note(
            **draft.model_dump(include=set(NoteDraft.model_fields)),
            id=key or uuid4().hex,
            author="user",
            revision=revision + 1,
            created_at=created,
            updated_at=now,
        )
        await tx.execute(
            "INSERT INTO note_revisions(id,revision,snapshot) VALUES (?,?,?)",
            (note.id, note.revision, note.model_dump_json()),
        )
        return note
