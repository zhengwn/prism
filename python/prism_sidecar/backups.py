"""Portable, versioned knowledge snapshots. Never import SQL or copy the whole DB."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import os
import re
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Literal
from uuid import uuid4

import aiosqlite
from pydantic import BaseModel, ConfigDict

from prism_sidecar import agents, config, events, notes, qa, revisions, units
from prism_sidecar.db import vec_available
from prism_sidecar.models import ContentType, ItemStatus, SourceKind, _CamelBase
from prism_sidecar.store._tx import write_transaction
from prism_sidecar.store.items import _fts_upsert
from prism_sidecar.store.tags import normalize_tag

# Only these columns may cross the backup boundary. In particular, exclude
# webhook credentials, diagnostic text, settings and arbitrary _meta rows.
V1_COLUMNS = {
    "sources": "id,name,kind,url,enabled,config_json,last_synced_at,created_at",
    "items": (
        "id,source_id,url,title_en,title_zh,summary_en,summary_zh,key_points_zh,tags_zh,"
        "author,published_at,fetched_at,distilled_at,status,content_type,duration_sec,"
        "metadata_json,content"
    ),
    "item_tags": "item_id,tag,created_at",
    "processing_paused": "source_id",
}


V2_COLUMNS = {
    **V1_COLUMNS,
    "events": "id,muted,merged_into",
    "daily_briefs": "day,created_at",
    "event_items": "item_id,event_id,day,stamp",
    "event_edits": "id,action,item_id,from_id,to_id,created_at",
    "followed_topics": "topic",
}


V3_COLUMNS = {**V2_COLUMNS, "saved_questions": "id,request,seen_at"}
V4_COLUMNS = {**V3_COLUMNS, "knowledge_units": units.COLUMNS}
V5_COLUMNS = {**V4_COLUMNS, "unit_history": "unit_id,revision,snapshot", "unit_links": units.LINK_COLUMNS}
V6_COLUMNS = {**V5_COLUMNS, "note_revisions": "id,revision,snapshot"}
V7_COLUMNS = {**V6_COLUMNS, "agent_projects": "id,name",
           "agent_records": "id,project_id,agent_id,request_id,snapshot"}
COLUMNS = {**V7_COLUMNS, "agent_history":"record_id,revision,snapshot",
           "agent_proposals":"id,record_id,agent_id,request_id,snapshot"}
VERSIONS = {1: V1_COLUMNS, 2: V2_COLUMNS, 3: V3_COLUMNS, 4: V4_COLUMNS, 5: V5_COLUMNS, 6: V6_COLUMNS, 7: V7_COLUMNS, 8: COLUMNS}


class Archive(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    version: Literal[1, 2, 3, 4, 5, 6, 7, 8]
    created: str
    tables: dict[str, list[list[str | int | None]]]
    sha256: str


class BackupInfo(_CamelBase):
    sources: int
    items: int
    tags: int
    units: int = 0
    notes: int = 0
    agent_records: int = 0
    path: str | None = None
    checksum: str


def _encode(data: object) -> bytes:
    return json.dumps(data, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def _digest(data: Archive) -> str:
    return hashlib.sha256(_encode(data.model_dump(exclude={"sha256"}))).hexdigest()


def _info(data: Archive, path: Path | None = None) -> BackupInfo:
    return BackupInfo(
        sources=len(data.tables["sources"]),
        items=len(data.tables["items"]),
        tags=len(data.tables["item_tags"]),
        agent_records=len(data.tables.get("agent_records", [])),
        notes=len({row[0] for row in data.tables.get("note_revisions", [])}),
        units=len(data.tables.get("knowledge_units", [])),
        path=str(path) if path else None,
        checksum=data.sha256,
    )


def _clean(obj: Any) -> Any:
    if isinstance(obj, dict):
        return {
            k: _clean(v)
            for k, v in obj.items()
            if not re.search(r"api.?key|password|secret|token|authorization|cookie", k, re.I)
        }
    if isinstance(obj, list):
        return [_clean(x) for x in obj]
    if isinstance(obj, str) and obj.startswith(("https://", "http://")):
        obj = re.sub(r"^(https?://)[^/]*@", r"\1", obj)
        return re.sub(r"([?&](?:api.?key|key|password|secret|token|access_token)=)[^&#]*", r"\1", obj, flags=re.I)
    return obj


def verify(blob: bytes) -> Archive:
    data = Archive.model_validate_json(blob)
    expected = VERSIONS[data.version]
    if not hmac.compare_digest(_digest(data), data.sha256) or data.tables.keys() != expected.keys():
        raise ValueError("invalid backup")
    datetime.fromisoformat(data.created)
    sources: set[str] = set()
    items: set[str] = set()
    urls: set[str] = set()
    tags: set[tuple] = set()
    paused: set[str] = set()
    required = {
        "sources": ("id", "name", "url", "created_at"),
        "items": ("id", "url", "published_at", "fetched_at"),
        "item_tags": ("tag", "created_at"),
        "processing_paused": ("source_id",),
    }
    for table, columns in V1_COLUMNS.items():
        for row in data.tables[table]:
            fields = dict(zip(columns.split(","), row, strict=True))
            if any(not fields[k] for k in required[table]):
                raise ValueError("missing required field")
            for key, val in fields.items():
                if key in ("enabled", "duration_sec"):
                    if val is not None and type(val) is not int:
                        raise ValueError("invalid number")
                elif val is not None and not isinstance(val, str):
                    raise ValueError("invalid text")
                if key.endswith("_at") and val is not None:
                    datetime.fromisoformat(str(val))
                if key in ("config_json", "metadata_json") and val is not None:
                    if not isinstance(json.loads(str(val)), dict):
                        raise ValueError("invalid metadata")
                if key in ("key_points_zh", "tags_zh") and val is not None:
                    arr = json.loads(str(val))
                    if not isinstance(arr, list) or not all(isinstance(x, str) for x in arr):
                        raise ValueError("invalid list")
            if "source_id" in fields and fields["source_id"] not in sources:
                raise ValueError("unknown source")
            if table == "sources":
                SourceKind(fields["kind"])
                if fields["enabled"] not in (0, 1):
                    raise ValueError("invalid enabled")
                if fields["id"] in sources:
                    raise ValueError("duplicate source")
                sources.add(str(fields["id"]))
            elif table == "items":
                ItemStatus(fields["status"])
                ContentType(fields["content_type"])
                if fields["id"] in items or fields["url"] in urls or fields["title_en"] is None:
                    raise ValueError("invalid item")
                items.add(str(fields["id"]))
                urls.add(str(fields["url"]))
            elif table == "item_tags":
                if fields["item_id"] not in items or normalize_tag(fields["tag"]) != fields["tag"]:
                    raise ValueError("invalid tag")
                pair = (fields["item_id"], fields["tag"])
                if pair in tags:
                    raise ValueError("duplicate tag")
                tags.add(pair)
            elif table == "processing_paused":
                if fields["source_id"] in paused:
                    raise ValueError("duplicate source pause")
                paused.add(str(fields["source_id"]))
    if data.version >= 2:
        _verify_events(data.tables, items)
    if data.version >= 3:
        seen_ids, requests = set(), set()
        for key, encoded, stamp in data.tables["saved_questions"]:
            if not isinstance(key,str) or not key or key in seen_ids or encoded in requests:
                raise ValueError("invalid saved question")
            qa.Question.model_validate_json(encoded)
            datetime.fromisoformat(stamp)
            seen_ids.add(key)
            requests.add(encoded)
    if data.version >= 4:
        bodies = {row[0]: row[-1] or "" for row in data.tables["items"]}
        versions: dict[str, units.Stored] = {}
        claims = set()
        for row in data.tables["knowledge_units"]:
            values = dict(zip(units.COLUMNS.split(","), row, strict=True))
            unit = units.Stored.model_validate(values)
            key = (unit.item_id, unit.quote, unit.claim)
            if (unit.item_id not in bodies or unit.id in versions or key in claims
                    or unit.model_dump() != values):
                raise ValueError("invalid knowledge unit")
            unit.check(bodies[unit.item_id])
            versions[unit.id] = unit
            claims.add(key)
        if data.version >= 5:
            history = {}
            for uid, revision, snapshot in data.tables["unit_history"]:
                old = units.Stored.model_validate_json(snapshot)
                if (uid not in versions or type(revision) is not int or (uid, revision) in history
                        or (old.id, old.revision, old.item_id) != (uid, revision, versions[uid].item_id)
                        or revision >= versions[uid].revision):
                    raise ValueError("invalid unit history")
                old.check(bodies[old.item_id])
                history[uid, revision] = old
            links = [units.parse_link(row) for row in data.tables["unit_links"]]
            units.validate_links(links, versions)
            for edge in links:
                for uid, revision in ((edge.base, edge.base_revision), (edge.peer, edge.peer_revision)):
                    if versions[uid].revision != revision and (uid, revision) not in history:
                        raise ValueError("unknown link revision")
    if data.version >= 6:
        notes.verify(data.tables["note_revisions"])
    if data.version >= 7:
        agents.verify(data.tables["agent_projects"], data.tables["agent_records"])
        revisions.verify(data.tables["agent_records"],data.tables.get("agent_history",[]),data.tables.get("agent_proposals",[]))
    return data


def _verify_events(tables: dict, items: set[str]) -> None:
    ids: set[str] = set()
    redirects: set[str] = set()
    for eid, muted, target in tables["events"]:
        if not isinstance(eid, str) or not eid or eid in ids or muted not in (0,1):
            raise ValueError("invalid event")
        ids.add(eid)
        if target is not None:
            redirects.add(eid)
    live = ids - redirects
    if any(target not in live for eid,_,target in tables["events"] if eid in redirects):
        raise ValueError("invalid merge")
    days: set[str] = set()
    for day, created in tables["daily_briefs"]:
        if date.fromisoformat(day).isoformat()!=day or day in days:
            raise ValueError("invalid date")
        datetime.fromisoformat(created)
        days.add(day)
    seen: set[str] = set()
    for item, eid, day, stamp in tables["event_items"]:
        if item in seen or eid not in live or day not in days or type(stamp) is not int:
            raise ValueError("invalid event membership")
        seen.add(item)
    if seen != items:
        raise ValueError("missing membership")
    edits = set()
    for key, action, item, old, new, created in tables["event_edits"]:
        if (type(key) is not int or key in edits or action not in ("merge","split")
            or item not in items or old not in ids or new not in ids or old==new):
            raise ValueError("invalid correction")
        datetime.fromisoformat(created)
        edits.add(key)
    topics = set()
    for (topic,) in tables["followed_topics"]:
        if not isinstance(topic,str) or not topic.strip() or len(topic)>60 or topic in topics:
            raise ValueError("invalid topic")
        topics.add(topic)


def _save(rows: dict[str, list[list[Any]]]) -> BackupInfo:
    for table in ("sources", "items"):
        names = COLUMNS[table].split(",")
        for row in rows[table]:
            row[names.index("url")] = _clean(row[names.index("url")])
            idx = names.index("config_json" if table == "sources" else "metadata_json")
            if row[idx]:
                row[idx] = _encode(_clean(json.loads(row[idx]))).decode()
    data = Archive(version=8, created=datetime.now(timezone.utc).isoformat(), tables=rows, sha256="")
    data.sha256 = _digest(data)
    folder = config.PRISM_DATA_DIR / "backups"
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = folder / f"prism-{datetime.now():%Y%m%d-%H%M%S}-{uuid4().hex[:10]}.json"
    tmp = target.with_suffix(".tmp")
    try:
        with os.fdopen(os.open(tmp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as stream:
            stream.write(_encode(data.model_dump()))
            stream.flush()
            os.fsync(stream.fileno())
        verify(tmp.read_bytes())
        tmp.replace(target)
    finally:
        tmp.unlink(missing_ok=True)
    return _info(data, target)


async def snapshot(tx: aiosqlite.Connection) -> BackupInfo:
    rows = {}
    for table, columns in COLUMNS.items():
        rows[table] = [list(row) for row in await tx.execute_fetchall(f"SELECT {columns} FROM {table}")]
    return await asyncio.to_thread(_save, rows)


async def create() -> BackupInfo:
    async with write_transaction() as tx:
        return await snapshot(tx)


async def restore(blob: bytes, checksum: str | None) -> BackupInfo:
    data = await asyncio.to_thread(verify, blob)
    if checksum is None:
        return _info(data)
    if not hmac.compare_digest(data.sha256, checksum):
        raise ValueError("backup changed")
    async with write_transaction() as tx:
        # Preserve a rollback copy before any deletion, while writes are excluded.
        previous = await snapshot(tx)
        if vec_available():
            await tx.execute("DELETE FROM items_vec")
        else:
            # IDs in a different snapshot can collide with stale vectors.
            await tx.execute("INSERT OR REPLACE INTO _meta VALUES ('reset_vectors', '1')")
        # Restoring a different project set must never revive old client access.
        await tx.execute("DELETE FROM agent_grants")
        await tx.execute("DELETE FROM agent_records")
        await tx.execute("DELETE FROM agent_projects")
        await tx.execute("DELETE FROM note_revisions")
        await tx.execute("DELETE FROM knowledge_units")
        await tx.execute("DELETE FROM sources")
        await tx.execute("DELETE FROM events")
        await tx.execute("DELETE FROM daily_briefs")
        await tx.execute("DELETE FROM followed_topics")
        await tx.execute("DELETE FROM saved_questions")
        await tx.execute("DELETE FROM sync_log")
        await tx.execute("DELETE FROM sync_jobs")
        await tx.execute(
            "DELETE FROM _meta WHERE key GLOB 'first_sync_done:*' OR key GLOB 'fail_streak:*' "
            "OR key GLOB 'retry_after:*'"
        )
        for table, columns in VERSIONS[data.version].items():
            params = ",".join("?" for _ in columns.split(","))
            await tx.executemany(f"INSERT INTO {table} ({columns}) VALUES ({params})", data.tables[table])
        await tx.execute("INSERT OR REPLACE INTO _meta VALUES ('sources_bootstrapped','1')")
        await tx.execute(
            "INSERT INTO _meta SELECT 'first_sync_done:' || id,last_synced_at FROM sources "
            "WHERE last_synced_at IS NOT NULL"
        )
        if data.version == 1:
            await events.backfill(tx)
        else:
            stamps = {m[0]: m[3] for m in data.tables["event_items"]}
            for row in data.tables["items"]:
                await events.index_terms(tx, row[0], row[3], stamps[row[0]])
        for row in data.tables["items"]:
            await _fts_upsert(tx, str(row[0]))
        if await tx.execute_fetchall("PRAGMA foreign_key_check"):
            raise ValueError("invalid references")
    return _info(data, Path(previous.path) if previous.path else None)
