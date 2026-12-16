import asyncio
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from secrets import token_hex

import pytest
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from prism_sidecar import agents, backups, db, notes
from prism_sidecar.app import app
from prism_sidecar.store._tx import write_transaction

pytestmark = pytest.mark.asyncio


@asynccontextmanager
async def connect(folder, token):
    params = StdioServerParameters(
        command=sys.executable,
        args=["-m", "prism_sidecar.mcp_server", "--project", "--data-dir", str(folder)],
        env={agents.TOKEN_ENV: token},
    )
    async with stdio_client(params) as (reader, writer), ClientSession(reader, writer) as client:
        await client.initialize()
        yield client


async def test_project_stdio_and_desktop_review(isolated_data_dir, monkeypatch):
    async with LifespanManager(app), AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8765") as c:
        path = "/api/agents"
        assert (await c.get(path)).status_code == 403
        token = token_hex(32)
        monkeypatch.setenv("PRISM_API_TOKEN", token)
        assert (await c.get(path)).status_code == 401
        c.headers["X-Prism-Token"] = token
        issued = await c.post(path, json=dict(name="Writer", mode="pending", newProject="A"))
        assert issued.status_code == 201 and issued.headers["cache-control"] == "no-store"
        grant = issued.json()["grant"]
        secret = issued.json()["token"]
        assert secret not in (await c.get(path)).text
        await notes.save(notes.NoteDraft(body="private", project="A"))
        async with connect(isolated_data_dir, secret) as client:
            assert {t.name for t in (await client.list_tools()).tools} == {
                "prism_capture",
                "prism_save_experience",
                "prism_list_experiences",
                "prism_get_context",
                "prism_get_knowledge",
                "prism_update_knowledge",
            }
            assert (await client.call_tool("prism_search", {"query": "private"})).isError
            args = dict(task="pack", request_id="one", body="Test on clean install")
            for extra in (dict(author="user"), dict(confirmed=True), dict(project_id="B"), dict(state="accepted")):
                assert (await client.call_tool("prism_capture", {**args, **extra})).isError
            bad = await client.call_tool("prism_capture", {**args, "body": secret})
            assert bad.isError and secret not in str(bad)
            first = await client.call_tool("prism_capture", args)
            assert not first.isError, first.content
            item = first.structuredContent
            assert item["state"] == "pending"
            assert (await client.call_tool("prism_capture", args)).structuredContent == item
            assert (await client.call_tool("prism_capture", {**args, "body": "different"})).isError
            assert (await client.call_tool("prism_list_experiences", {})).structuredContent == {"records": []}
            root = "/api/agent-records"
            assert len((await c.get(root + "?state=pending")).json()) == 1
            review = root + "/" + item["id"]
            assert (await c.post(review + "/confirm")).status_code == 409
            assert (await c.post(review + "/accept")).json()["confirmedAt"] is None
            assert (await c.post(review + "/reject")).status_code == 409
            assert (await c.post(review + "/confirm")).json()["confirmedAt"]
            result = await client.call_tool(
                "prism_save_experience",
                {**args, "request_id": "two", "method": "install", "result": "OK", "verification": "macOS only"},
            )
            assert not result.isError
            pending = (await c.get(root + "?state=pending")).json()[0]
            assert pending["content"]["verification"] == "macOS only" and pending["author"] == "Writer"
            assert (await c.post(root + "/" + pending["id"] + "/reject")).status_code == 200
            rows = (await client.call_tool("prism_list_experiences", {})).structuredContent["records"]
            assert len(rows) == 1 and rows[0]["confirmedAt"]
            assert (await c.delete(path + "/" + grant["id"])).status_code == 200
            assert (await client.call_tool("prism_list_experiences", {})).isError
            assert (await client.call_tool("prism_capture", args)).isError


async def test_scope_concurrency_upgrade_and_restore(isolated_data_dir):
    await db.init_db()
    await notes.save(notes.NoteDraft(body="private"))
    async with write_transaction() as tx:
        for table in ["agent_records", "agent_grants", "agent_projects"]:
            await tx.execute(f"DROP TABLE {table}")
        await tx.execute("UPDATE _meta SET value='13' WHERE key='schema_version'")
    await db.close_db()
    await db.init_db()
    assert len(await notes.listing("", 1, 0)) == 1
    writer = await agents.issue(agents.GrantRequest(name="A", new_project="first", mode="direct"))
    reader = await agents.issue(agents.GrantRequest(name="A", project_id=writer.grant.project_id, mode="read"))
    other = await agents.issue(agents.GrantRequest(name="A", new_project="second", mode="direct"))
    data = agents.Experience(
        request_id="one", task="demo", body="test", method="run", result="OK", verification="local"
    )
    results = await asyncio.gather(*(agents.submit(writer.token, data) for _ in range(5)))
    assert len({r["id"] for r in results}) == 1
    async with connect(isolated_data_dir, reader.token) as client:
        assert (await client.call_tool("prism_save_experience", data.model_dump())).isError
        rows = (await client.call_tool("prism_list_experiences", {})).structuredContent["records"]
        assert len(rows) == 1 and not rows[0]["confirmedAt"] and rows[0]["author"] == "A"
        assert (await client.call_tool("prism_list_experiences", {"project_id": other.grant.project_id})).isError
    assert not await agents.project_records(other.token, "", 0, 10)
    assert (await agents.submit(other.token, data))["id"] != results[0]["id"]
    info = await backups.create()
    blob = Path(info.path).read_bytes()
    assert (
        info.agent_records == 2
        and writer.token.encode() not in blob
        and agents.digest(writer.token).encode() not in blob
    )
    bad = backups.verify(blob)
    bad.tables["agent_records"][0][1] = "invalid"
    bad.sha256 = backups._digest(bad)
    with pytest.raises(ValueError):
        await backups.restore(bad.model_dump_json().encode(), bad.sha256)
    assert len((await agents.access()).grants) == 3
    await backups.restore(blob, info.checksum)
    assert not (await agents.access()).grants
    with pytest.raises(agents.Denied):
        await agents.submit(writer.token, data)
    assert len(await agents.listing("accepted", "", 0, 10)) == 2
    old = backups.verify(blob)
    old.version = 6
    old.tables.pop("agent_projects")
    old.tables.pop("agent_history")
    old.tables.pop("agent_proposals")
    old.tables.pop("agent_records")
    old.sha256 = backups._digest(old)
    await backups.restore(old.model_dump_json().encode(), old.sha256)
    assert not (await agents.access()).projects and len(await notes.listing("", 1, 0)) == 1


async def test_cross_client_context_history_and_proposals(isolated_data_dir, monkeypatch):
    from prism_sidecar import project_context

    async with LifespanManager(app), AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8765") as c:
        token = token_hex(32)
        monkeypatch.setenv("PRISM_API_TOKEN", token)
        c.headers["X-Prism-Token"] = token
        writer = await agents.issue(agents.GrantRequest(name="A", new_project="Build", mode="direct"))
        project = writer.grant.project_id
        reviewer = await agents.issue(
            agents.GrantRequest(name="B", project_id=project, mode="pending", can_suggest=True)
        )
        outsider = await agents.issue(
            agents.GrantRequest(name="B", new_project="Different", mode="direct", can_suggest=True)
        )
        data = dict(
            request_id="build",
            task="桌面打包",
            body="安装",
            attempts="缺失运行库",
            method="干净环境复验",
            result="启动成功",
            verification="macOS",
            limitations="未测 Windows",
        )
        async with connect(isolated_data_dir, writer.token) as a:
            item = (await a.call_tool("prism_save_experience", data)).structuredContent
            key = item["id"]
            patch = dict(request_id="fix", revision=1, record_id=key, changes={"method": "补齐依赖"})
            assert (await a.call_tool("prism_update_knowledge", patch)).isError
        pending = await agents.submit(
            reviewer.token, agents.Capture(request_id="draft", task="桌面打包", body="hidden")
        )
        await notes.save(notes.NoteDraft(body="打包 private", project="Build"))
        root = "/api/agent-records/" + key
        assert (await c.post(root + "/confirm")).status_code == 200
        async with connect(isolated_data_dir, reviewer.token) as b:

            async def call(name, **args):
                result = await b.call_tool("prism_" + name, args)
                assert not result.isError, result.content
                return result.structuredContent

            assert (await b.call_tool("prism_get_knowledge", {"record_id": pending["id"]})).isError
            context = await call("get_context", task="如何复验打包流程")
            assert len(context["records"]) == 1
            hit = context["records"][0]
            assert hit["id"] == key and hit["confirmedAt"] and hit["content"]["attempts"] == "缺失运行库"
            assert hit["content"]["limitations"] == "未测 Windows"
            small = await call("get_context", task="打包", max_chars=256)
            assert small["truncated"] and small["records"][0]["citationOnly"] and project_context.size(small) <= 256
            assert (await call("get_context", task="unrelated"))["status"] == "insufficient"
            for changes in ({"confirmedAt": "now"}, {"author": "user"}, {"method": token + " token=" + token}):
                assert (await b.call_tool("prism_update_knowledge", {**patch, "changes": changes})).isError
            proposal = await call("update_knowledge", **patch)
            assert proposal["state"] == "pending" and await call("update_knowledge", **patch) == proposal
            assert (await b.call_tool("prism_update_knowledge", {**patch, "changes": {"body": "other"}})).isError
            assert "补齐依赖" not in str(await call("get_knowledge", record_id=key))
            decision = "/api/agent-proposals/" + proposal["proposalId"]
            assert (await c.get("/api/agent-records")).json()[0]["pendingProposals"] == 1
            assert (await c.post(decision + "/accept")).status_code == 200
            assert (await c.post(decision + "/accept")).status_code == 409
            updated = (await call("get_knowledge", record_id=key))["record"]
            assert (
                updated["revision"] == 2 and not updated["confirmedAt"] and updated["content"]["method"] == "补齐依赖"
            )
            assert (await c.post(root + "/confirm?revision=1")).status_code == 409
            assert (await call("update_knowledge", **{**patch, "request_id": "stale"}))["state"] == "conflict"
            stale = await call(
                "update_knowledge", **{**patch, "request_id": "later", "revision": 2, "changes": {"body": "later"}}
            )
            change = dict(revision=2, changes={"method": "人工纠正"})
            responses = await asyncio.gather(*(c.put(root, json=change) for _ in range(2)))
            assert sorted(r.status_code for r in responses) == [200, 409]
            url = "/api/agent-proposals/" + stale["proposalId"]
            assert (await c.post(url + "/accept")).status_code == 409
            assert (await c.post(url + "/reject")).status_code == 200
            latest = (await call("get_context", task="桌面打包"))["records"][0]
            assert latest["revision"] == 3 and latest["content"]["method"] == "人工纠正"
            old = await call("get_knowledge", record_id=key, revision=1)
            assert old["record"]["confirmedAt"] and old["currentRevision"] == 3
            assert (await agents.submit(writer.token, agents.Experience(**data)))["revision"] == 3
            await agents.revoke(reviewer.grant.id)
            for tool, args in [
                ("get_context", {"task": "打包"}),
                ("get_knowledge", {"record_id": key}),
                ("update_knowledge", patch),
            ]:
                assert (await b.call_tool("prism_" + tool, args)).isError
        async with connect(isolated_data_dir, outsider.token) as other:
            assert not (await other.call_tool("prism_get_context", {"task": "打包"})).structuredContent["records"]
            assert (await other.call_tool("prism_get_knowledge", {"record_id": key, "revision": 1})).isError
            assert (await other.call_tool("prism_update_knowledge", patch)).isError
        history = (await c.get(root + "/history")).json()
        assert len(history["history"]) == 3 and len(history["proposals"]) == 2
        info = await backups.create()
        blob = Path(info.path).read_bytes()
        bad = backups.verify(blob)
        bad.tables["agent_history"].pop()
        bad.sha256 = backups._digest(bad)
        with pytest.raises(ValueError):
            await backups.restore(bad.model_dump_json().encode(), bad.sha256)
        await backups.restore(blob, info.checksum)
        assert (await c.get(root + "/history")).json() == history


async def test_v14_grant_and_v7_archive_do_not_grant_suggestions():
    from sqlite3 import IntegrityError

    from prism_sidecar import project_context, revisions

    await db.init_db()
    writer = await agents.issue(agents.GrantRequest(name="Old", new_project="Demo", mode="direct"))
    first = await agents.submit(
        writer.token,
        agents.Experience(task="package", request_id="a", body="build", method="run", result="ok", verification="web"),
    )
    await agents.submit(
        writer.token,
        agents.Experience(
            task="package", request_id="b", body="build", method="run", result="failed", verification="native"
        ),
    )
    async with write_transaction() as tx:
        await tx.execute("DROP TABLE agent_history")
        await tx.execute("DROP TABLE agent_proposals")
        await tx.execute("ALTER TABLE agent_grants DROP COLUMN can_suggest")
        rows = await tx.execute_fetchall("SELECT id,snapshot FROM agent_records")
        for key, raw in rows:
            original = agents.Submission.model_validate_json(raw)
            await tx.execute(
                "UPDATE agent_records SET snapshot=? WHERE id=?",
                (original.model_dump_json(exclude={"revision", "proposal_id", "edited_at"}), key),
            )
        await tx.execute("UPDATE _meta SET value='14' WHERE key='schema_version'")
    await db.close_db()
    await db.init_db()
    assert not (await agents.access()).grants[0].can_suggest
    request = revisions.Suggestion(record_id=first["id"], request_id="update", revision=1, changes={"body": "revised"})
    with pytest.raises(agents.Denied):
        await revisions.propose(writer.token, request)
    context = await project_context.context(writer.token, "package", 5, 6000)
    assert len(context["records"]) == 2
    assert all(
        r["revision"] == 1 and r["differentResults"] and "limitations" in r["missing"] for r in context["records"]
    )
    archive = backups.verify(Path((await backups.create()).path).read_bytes())
    archive.version = 7
    archive.tables = {k: v for k, v in archive.tables.items() if k in backups.V7_COLUMNS}
    archive.sha256 = backups._digest(archive)
    blob = archive.model_dump_json().encode()
    await revisions.edit(first["id"], revisions.Change(revision=1, changes={"body": "replacement"}))
    async with write_transaction() as tx:
        await tx.execute("CREATE TRIGGER fail BEFORE INSERT ON agent_records BEGIN SELECT RAISE(ABORT,'fail'); END")
    with pytest.raises(IntegrityError):
        await backups.restore(blob, archive.sha256)
    assert (await revisions.knowledge(writer.token, first["id"], 1))["currentRevision"] == 2
    async with write_transaction() as tx:
        await tx.execute("DROP TRIGGER fail")
    await backups.restore(blob, archive.sha256)
    assert not (await agents.access()).grants
    assert (await revisions.details(first["id"])).history[0].revision == 1
