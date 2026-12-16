import asyncio
from pathlib import Path
from sqlite3 import IntegrityError
from unittest.mock import AsyncMock

import pytest
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient

from prism_sidecar import backups, db, embeddings, mcp_server, notes, qa, units, webhooks
from prism_sidecar.app import app
from prism_sidecar.store._tx import write_transaction
from tests.test_unit_review import add

pytestmark = pytest.mark.asyncio


async def test_private_capture_and_history(monkeypatch):
    outbound = AsyncMock()
    monkeypatch.setattr(webhooks, "dispatch_for_items", outbound)
    monkeypatch.setattr(embeddings, "embed_texts", outbound)
    monkeypatch.setattr(qa, "ask", outbound)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8765") as c:
        async with LifespanManager(app):
            for invalid in [{"body": " "}, {"body": "x", "author": "agent"}, {"body": "x", "state": "confirmed"}]:
                assert (await c.post("/api/notes", json=invalid)).status_code == 422
            original = (await c.post("/api/notes", json={"body": "干净环境 private-canary"})).json()
            path = "/api/notes/" + original["id"]
        async with LifespanManager(app):
            assert (await c.get("/api/notes?q=干净")).json() == [original]
            assert "private-canary" not in str(await mcp_server.prism_search("干净"))
            evidence = await mcp_server.prism_evidence("干净环境")
            assert evidence["status"] == "insufficient"
            assert "private-canary" not in str(evidence)
            assert (await c.get("/api/items")).json() == []
            edit = dict(
                body="  # 方法\n- test\n```py\n  pass\n```\n",
                conditions="macOS",
                materials=[dict(kind=k, source="local", text="sample") for k in ("task", "conversation")],
                extensions={"custom": [1, True]},
                revision=1,
            )
            results = await asyncio.gather(*(c.put(path, json=edit) for _ in range(2)))
            ok, conflict = sorted(results, key=lambda r: r.status_code)
            assert ok.status_code == 200 and conflict.status_code == 409
            assert conflict.json()["detail"] == ok.json()
            assert (await c.get("/api/notes?q=macos")).json() == [ok.json()]
            assert (await c.get("/api/notes?q=干净")).json() == []
            changed = (await c.put(path, json={"body": "new", "revision": 2})).json()
            for field in ("materials", "extensions", "conditions"):
                assert changed[field] == edit[field]
            assert (await c.post(path + "/restore/1?revision=2")).status_code == 409
            restored = (await c.post(path + "/restore/1?revision=3")).json()
            assert restored["body"] == original["body"] and restored["revision"] == 4
            assert (await c.get(path + "/history")).json() == [restored, changed, ok.json(), original]

    outbound.assert_not_called()


async def test_v12_upgrade_and_backup_rollback():
    await db.init_db()
    unit = await units.save(units.Draft(**await add("old", "原文")))
    async with write_transaction() as tx:
        await tx.execute("DROP TABLE note_revisions")
        await tx.execute("UPDATE _meta SET value='12' WHERE key='schema_version'")
    await db.close_db()
    await db.init_db()
    first = await notes.save(notes.NoteDraft(body="first"))
    second = await notes.save(notes.NoteDraft(body="second"), first.id, 1)
    info = await backups.create()
    assert info.notes == 1
    blob = Path(info.path).read_bytes()
    old = backups.verify(blob)
    old.tables["note_revisions"].pop(0)
    old.sha256 = backups._digest(old)
    with pytest.raises(ValueError):
        backups.verify(old.model_dump_json().encode())
    old.tables.pop("agent_history")
    old.tables.pop("agent_proposals")
    old.tables.pop("agent_records")
    old.tables.pop("agent_projects")
    old.version = 5
    old.tables.pop("note_revisions")
    old.sha256 = backups._digest(old)
    await backups.restore(old.model_dump_json().encode(), old.sha256)
    assert await notes.listing("", 10, 0) == []
    assert (await units.review(unit.id, 1)).history == []
    await backups.restore(blob, info.checksum)
    async with write_transaction() as tx:
        await tx.execute("CREATE TRIGGER fail BEFORE INSERT ON sources BEGIN SELECT RAISE(ABORT,'fail'); END")
    with pytest.raises(IntegrityError):
        await backups.restore(blob, info.checksum)
    assert await notes.history(first.id) == [second, first]
