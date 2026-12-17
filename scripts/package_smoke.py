"""Exercise installed binaries without developer tools on the child PATH."""

from __future__ import annotations

import argparse
import json
import os
import queue
import secrets
import shutil
import signal
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
from contextlib import closing, contextmanager
from datetime import date
from email.utils import formatdate
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Iterator
from urllib.request import ProxyHandler, Request, build_opener

ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
WIN = os.name == "nt"
EXE = "prism-sidecar.exe" if WIN else "prism-sidecar"
BUNDLE = ROOT / "src-tauri/target/release"
DEFAULT_BIN = (
    BUNDLE if WIN else BUNDLE / "bundle/macos/Prism.app/Contents/MacOS"
) / EXE
TOOLS = {
    "prism_daily_brief",
    "prism_evidence",
    "prism_get_item",
    "prism_list_events",
    "prism_list_sources",
    "prism_list_webhooks",
    "prism_recent_items",
    "prism_register_webhook",
    "prism_search",
    "prism_set_source_enabled",
    "prism_set_webhook_enabled",
    "prism_subscribe",
}


def isolated_env(home: Path) -> dict[str, str]:
    home.mkdir(parents=True, exist_ok=True)
    data = home / ".prism"
    data.mkdir(exist_ok=True)
    env = {
        key: os.environ[key]
        for key in (
            # Windows expands %SystemDrive% when locating the shared shell
            # cache. An unresolved path becomes relative to the probe's cwd.
            "SYSTEMDRIVE",
            "PROGRAMDATA",
            "SYSTEMROOT",
            "WINDIR",
            "TEMP",
            "TMP",
            "TMPDIR",
            "COMSPEC",
            "LANG",
            "LC_ALL",
            "USER",
            "USERNAME",
            "PATHEXT",
        )
        if key in os.environ
    }
    env.update(
        HOME=str(home),
        USERPROFILE=str(home),
        PRISM_DATA_DIR=str(data),
        PRISM_DAILY_SYNC_DISABLED="1",
        PYTHONUTF8="1",
        PYTHONIOENCODING="utf-8",
        PATH=str(Path(env["SYSTEMROOT"]) / "System32") if WIN else "/usr/bin:/bin",
    )
    if not WIN:
        # Some developer machines provide a Python shim in /usr/bin.
        # Only the OS kill utility is needed for Unix process-group cleanup.
        tools = home / "tools"
        tools.mkdir(exist_ok=True)
        if not (tools / "kill").exists():
            (tools / "kill").symlink_to("/bin/kill")
        env["PATH"] = str(tools)
    for tool in ("uv", "node", "npm", "python", "python3"):
        assert not shutil.which(tool, path=env["PATH"]), tool
    return env


class Fixture(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        """Simulate the two chat adapters and MiniMax vector indexing."""
        if self.path not in ("/v1/chat/completions", "/v1/embeddings"):
            self.send_error(404)
            return
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path == "/v1/embeddings":
            vector = [1.0] + [0.0] * 1535
            self.reply_json({"vectors": [vector for _ in request["texts"]]})
            return
        if "PrismFixture" not in str(request["messages"]):
            self.send_error(400)
            return
        content = json.dumps({
            "title_zh": "测试", "summary_zh": "本地模拟提炼",
            "key_points_zh": ["测试"], "tags_zh": ["本地"],
        })
        self.reply_json({
            "id": "chatcmpl-test", "object": "chat.completion",
            "created": int(time.time()), "model": request["model"],
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": content}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 12, "total_tokens": 22},
        })

    def reply_json(self, body: dict[str, Any]) -> None:
        blob = json.dumps(body).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(blob)))
        self.end_headers()
        self.wfile.write(blob)

    def do_GET(self) -> None:
        content = '<rss version="2.0"><channel><title>Offline</title>'
        for n in range(2):
            content += (
                f"<item><title>Orion 2.0 launch {['announcement', 'review'][n]}</title>"
                f"<link>https://example.org/orion/{n}</link><pubDate>{formatdate(usegmt=True)}</pubDate>"
                f"<description>PrismFixture 原始报道 {n}.</description></item>"
            )
        blob = (content + "</channel></rss>").encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/rss+xml; charset=utf-8")
        self.send_header("Content-Length", str(len(blob)))
        self.end_headers()
        self.wfile.write(blob)


@contextmanager
def fixture() -> Iterator[int]:
    with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server.server_port
        finally:
            server.shutdown()
            thread.join()


def stop(proc: subprocess.Popen) -> None:
    if proc.poll() is not None:
        return
    if WIN:
        subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], check=True)
    else:
        os.killpg(proc.pid, signal.SIGTERM)
    try:
        proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
        if not WIN:
            os.killpg(proc.pid, signal.SIGKILL)
        proc.wait(timeout=10)
        raise


def wait_closed(port: int) -> None:
    for _ in range(100):
        with socket.socket() as sock:
            if sock.connect_ex(("127.0.0.1", port)) != 0:
                return
        time.sleep(0.1)
    raise AssertionError(f"leftover listener on {port}")


@contextmanager
def service(
    binary: Path, home: Path, version: str = VERSION, *,
    model_fixture: tuple[str, int] | None = None,
) -> Iterator[Any]:
    env = isolated_env(home)
    if model_fixture:
        provider, fixture_port = model_fixture
        env.update(
            PRISM_ACTIVE_PROVIDER=provider,
            LITELLM_LOCAL_MODEL_COST_MAP="True",
            HTTP_PROXY="http://127.0.0.1:1",
            HTTPS_PROXY="http://127.0.0.1:1",
            NO_PROXY="127.0.0.1,localhost",
        )
        env[f"{provider.upper()}_API_KEY"] = secrets.token_urlsafe()
        env[f"{provider.upper()}_API_BASE"] = f"http://127.0.0.1:{fixture_port}/v1"
    env["PRISM_API_TOKEN"] = secrets.token_urlsafe()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    opener = build_opener(ProxyHandler({}))

    def api(route: str, payload: Any = None, method: str | None = None) -> Any:
        data = json.dumps(payload).encode() if payload is not None else None
        req = Request(
            f"http://127.0.0.1:{port}{route}",
            data=data,
            method=method,
            headers={
                "Content-Type": "application/json",
                "X-Prism-Token": env["PRISM_API_TOKEN"],
            },
        )
        with opener.open(req, timeout=30) as response:
            return json.load(response)

    proc = subprocess.Popen(
        [binary, "--port", str(port)], env=env, cwd=home, start_new_session=not WIN
    )
    try:
        for _ in range(600):
            if proc.poll() is not None:
                raise RuntimeError(f"Sidecar exited {proc.returncode}")
            try:
                health = api("/health")
                break
            except OSError:
                time.sleep(0.2)
        else:
            raise TimeoutError("Sidecar startup")
        assert health["version"] == version and health["ok"], health
        assert Path(health["dbPath"]).resolve() == (home / ".prism/data.db").resolve()
        assert health["distillerConfigured"] == bool(model_fixture)
        yield api
    finally:
        stop(proc)
        wait_closed(port)


def sync_fixture(api: Any, port: int) -> tuple[str, str]:
    src = api(
        "/api/sources",
        {
            "name": "Local fixture",
            "kind": "rss",
            "url": f"http://127.0.0.1:{port}/feed",
        },
    )
    job = api("/api/sync/" + src["id"], {})
    for _ in range(150):
        job = api("/api/sync/" + job["jobId"])
        if job["status"] not in ("pending", "running"):
            break
        time.sleep(0.2)
    assert job["status"] == "done" and job["itemsNew"] == 2, job
    items = api("/api/items?source_id=" + src["id"])
    iid = items[0]["id"]
    api("/api/items/" + iid, {"status": "starred"}, "PATCH")
    api("/api/items/" + iid + "/tags", {"tag": "迁移"})
    return src["id"], iid


PROJECT_TOOLS = {
    "prism_capture", "prism_save_experience", "prism_list_experiences",
    "prism_get_context", "prism_get_knowledge", "prism_update_knowledge",
}


@contextmanager
def session(binary: Path, home: Path, token: str | None = None) -> Iterator[Any]:
    env = isolated_env(home)
    args = ["mcp", "--data-dir", env["PRISM_DATA_DIR"]]
    if token is not None:
        env["PRISM_AGENT_TOKEN"] = token
        args.append("--project")
    diagnostic = home / "mcp-stderr.log"
    err = diagnostic.open("wb")
    proc = subprocess.Popen(
        [binary, *args],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=err,
        cwd=home,
        env=env,
        start_new_session=not WIN,
    )
    responses: queue.Queue = queue.Queue()

    def read() -> None:
        for line in proc.stdout:
            responses.put(line)
        responses.put(None)

    thread = threading.Thread(target=read, daemon=True)
    thread.start()

    def rpc(method: str, params: dict, idx: int | None = None) -> dict:
        data = {"jsonrpc": "2.0", "method": method, "params": params}
        if idx is not None:
            data["id"] = idx
        proc.stdin.write((json.dumps(data) + "\n").encode())
        proc.stdin.flush()
        if idx is None:
            return {}
        while True:
            line = responses.get(timeout=90)
            assert line, f"MCP stdout closed: {proc.poll()}"
            message = json.loads(line)
            if "id" not in message:
                continue
            assert message["id"] == idx and "result" in message, message
            return message["result"]

    try:
        rpc(
            "initialize",
            {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "prism-smoke", "version": "1"},
            },
            1,
        )
        rpc("notifications/initialized", {})
        tools = rpc("tools/list", {}, 2)["tools"]
        assert {tool["name"] for tool in tools} == (PROJECT_TOOLS if token else TOOLS)
        yield rpc
        proc.stdin.close()
        assert proc.wait(timeout=30) == 0, diagnostic.read_text(errors="replace")
        assert b"Traceback" not in diagnostic.read_bytes(), diagnostic.read_text(
            errors="replace"
        )
    finally:
        stop(proc)
        thread.join(timeout=5)
        err.close()


def mcp(binary: Path, home: Path, iid: str) -> None:
    env = isolated_env(home)
    config = json.loads(
        subprocess.check_output([binary, "mcp-config"], env=env, cwd=home, timeout=90)
    )
    server = config["mcpServers"]["prism"]
    assert Path(server["command"]).resolve() == binary and server["args"] == ["mcp"]
    with session(binary, home) as rpc:
        for number, (name, params) in enumerate(
            [
                ("prism_get_item", {"item_id": iid}),
                ("prism_evidence", {"question": "PrismFixture"}),
                ("prism_list_events", {}),
                ("prism_daily_brief", {"day": date.today().isoformat()}),
            ],
            3,
        ):
            result = rpc("tools/call", {"name": name, "arguments": params}, number)
            assert not result.get("isError") and iid in json.dumps(
                result["structuredContent"]
            ), name
        answer = rpc("tools/call", {"name": "prism_evidence", "arguments": {"question": "可移植性"}}, 7)
        notes = answer["structuredContent"]["unitEvidence"]
        assert [(n["revision"], n["usable"]) for n in notes] == [(1, True), (2, False)]
        assert notes[0]["itemId"] == iid and notes[0]["quote"] == "PrismFixture"
        print("MCP stdio: general tools, item, evidence, events and brief OK")


def project_workflow(binary: Path, home: Path, api: Any) -> None:
    private = "PrivateFixture"
    note = api("/api/notes", {"body": private})
    path = "/api/notes/" + note["id"]
    api(path, {"revision": 1, "body": "# Offline", "conditions": "clean install"}, "PUT")
    assert api("/api/notes?q=clean")[0]["id"] == note["id"]
    api(path + "/restore/1?revision=2", {})
    assert [v["revision"] for v in api(path + "/history")] == [3, 2, 1]

    writer = api("/api/agents", {"newProject": "Release", "name": "A", "mode": "direct"})
    project = writer["grant"]["projectId"]
    editor = api("/api/agents", {"projectId": project, "name": "B", "mode": "pending", "canSuggest": True})

    def call(name: str, args: dict, idx: int, denied: bool = False) -> dict:
        result = rpc("tools/call", {"name": "prism_" + name, "arguments": args}, idx)
        assert bool(result.get("isError")) == denied, name
        return {} if denied else result["structuredContent"]

    with session(binary, home, writer["token"]) as rpc:
        data = {"request_id": "release", "task": "Packaging", "body": "Run without developer tools",
                "attempts": "Missing runtime", "method": "Clean install", "result": "Passed",
                "verification": "Fixture only", "limitations": "No external services"}
        first = call("save_experience", data, 3)
        assert first == call("save_experience", data, 4)
        key = first["id"]
        change = {"request_id": "edit", "record_id": key, "revision": 1, "changes": {"body": "Revised fixture"}}
        call("update_knowledge", change, 5, denied=True)

    with session(binary, home, editor["token"]) as rpc:
        pending = call("capture", {"request_id": "draft", "task": "Packaging", "body": "Unreviewed"}, 3)
        assert pending["state"] == "pending"
        call("get_knowledge", {"record_id": pending["id"]}, 4, denied=True)
        assert not call("list_experiences", {"q": private}, 5)["records"]
        context = call("get_context", {"task": "Packaging"}, 6)
        assert [r["id"] for r in context["records"]] == [key]
        assert context["records"][0]["content"]["verification"] == data["verification"]
        proposal = call("update_knowledge", change, 7)
        assert proposal == call("update_knowledge", change, 8)
        api("/api/agent-proposals/" + proposal["proposalId"] + "/accept", {})
        old = call("get_knowledge", {"record_id": key, "revision": 1}, 9)
        assert old["currentRevision"] == 2 and old["record"]["content"]["body"] == data["body"]
        path = "/api/agent-records/" + key
        api(path, {"revision": 2, "changes": {"body": "Human correction"}}, "PUT")
        api(path + "/confirm?revision=3", {})
        latest = call("get_context", {"task": "Packaging"}, 10)["records"][0]
        assert latest["revision"] == 3 and latest["confirmedAt"] and latest["content"]["body"] == "Human correction"
        api("/api/agents/" + editor["grant"]["id"], method="DELETE")
        call("get_knowledge", {"record_id": key}, 11, denied=True)
        call("capture", {"request_id": "after", "task": "Testing", "body": "Denied"}, 12, denied=True)
    print("Private note, project stdio, scoped context, revisions and live revocation OK")


def seed_v6(home: Path) -> None:
    env = isolated_env(home)
    with closing(sqlite3.connect(Path(env["PRISM_DATA_DIR"]) / "data.db")) as db:
        db.executescript(
            (ROOT / "scripts/fixtures/prism-v050.sql").read_text(encoding="utf-8")
        )
        db.execute(
            "INSERT INTO sources(id,name,kind,url) VALUES('legacy','Legacy','rss','https://example.org')"
        )
        db.execute(
            "INSERT INTO items(id,source_id,url,title_en,content,published_at,status,content_type) "
            "VALUES('old','legacy','https://example.org/old','Old','historicaltext',"
            "'2026-01-01T00:00:00Z','starred','article')"
        )
        db.execute("INSERT INTO item_tags(item_id,tag) VALUES('old','迁移')")
        db.commit()


def run(
    binary: Path, legacy: Path | None, output: Path | None, incoming: Path | None
) -> None:
    with tempfile.TemporaryDirectory(prefix="Prism package ") as tmp, fixture() as port:
        home = Path(tmp) / "profile"
        if legacy:
            with service(legacy, home, "0.5.0") as api:
                sid, iid = sync_fixture(api, port)
        else:
            seed_v6(home)
            sid, iid = "legacy", "old"
        with closing(sqlite3.connect(home / ".prism/data.db")) as db:
            assert db.execute(
                "SELECT value FROM _meta WHERE key='schema_version'"
            ).fetchone() == ("6",)
        with service(binary, home) as api:
            assert api("/api/search/status")["vec_available"]
            item = api("/api/items/" + iid)
            assert (
                item["sourceId"] == sid
                and item["status"] == "starred"
                and item["userTags"] == ["迁移"]
            )
            if not legacy:
                assert api("/api/items?q=historicaltext")[0]["id"] == iid
                sid, iid = sync_fixture(api, port)
            print(
                "v0.5.0 →",
                VERSION,
                "subscriptions, raw items, tags, stars, FTS and vec0 OK",
            )
            brief = api("/api/briefs/" + date.today().isoformat())
            event = next(
                e
                for e in brief["events"]
                if any(a["itemId"] == iid for a in e["articles"])
            )
            assert len(event["articles"]) == 2
            api(
                "/api/events/edit",
                {"action": "split", "eventId": event["eventId"], "itemIds": [iid]},
            )
            evidence = api(
                "/api/qa",
                {"question": "PrismFixture", "generate": False, "semantic": False},
            )
            assert iid in {e["itemId"] for e in evidence["evidence"]}
            api("/api/questions", {"question": "PrismFixture"})
            unit = api("/api/units", {
                "itemId": iid, "title": "Fixture", "claim": "Local test", "kind": "case",
                "quote": "PrismFixture", "state": "confirmed", "problem": "可移植性",
            })
            assert api("/api/units?state=confirmed") == [unit]
            peer = api("/api/units", {
                "itemId": iid, "title": "Another lesson", "claim": "First claim", "kind": "lesson",
                "quote": "PrismFixture", "problem": "可移植性",
            })
            path = "/api/units/" + peer["id"]
            api(path, {"itemId": iid, "title": "Another lesson", "claim": "Revised claim",
                "kind": "lesson", "quote": "PrismFixture", "problem": "可移植性", "revision": 1}, "PUT")
            api(path + "/links", {"peer": unit["id"], "relation": "supplement",
                "baseRevision": 2, "peerRevision": 1})
            project_workflow(binary, home, api)
            info = api("/api/backups", {})
            assert info["units"] == 2 and info["notes"] == 1 and info["agentRecords"] == 2
            local = api("/api/qa", {"question": "可移植性", "semantic": False, "generate": False})
            assert local["reason"] == "confirmedUnits" and local["unitEvidence"][0]["id"] == unit["id"]
            exported = Path(api("/api/qa/export", local)["path"]).read_text(encoding="utf-8")
            assert unit["id"] in exported and peer["id"] in exported
            archive = Path(info["path"]).read_bytes()
            if output:
                output.parent.mkdir(parents=True, exist_ok=True)
                output.write_bytes(archive)
        mcp(binary, home, iid)
        # Compare portable data rather than transient reindex/processing state.
        if incoming:
            archive = incoming.read_bytes()
        tables = json.loads(archive)["tables"]
        assert tables["event_edits"] and tables["saved_questions"]
        assert "agent_grants" not in tables and b"prism_agent_" not in archive
        assert len(tables["agent_history"]) == 2 and len(tables["agent_proposals"]) == 1
        with service(binary, Path(tmp) / "restored") as api:
            data = json.loads(archive)
            preview = api("/api/backups/restore", data)
            api("/api/backups/restore?confirm=" + preview["checksum"], data)
            restored = json.loads(Path(api("/api/backups", {})["path"]).read_bytes())[
                "tables"
            ]
            assert restored.keys() == tables.keys()
            assert not api("/api/agents")["grants"]
            assert api("/api/notes?q=PrivateFixture")[0]["revision"] == 3
            record = api("/api/agent-records")[0]
            history = api("/api/agent-records/" + record["id"] + "/history")
            assert record["confirmedAt"] and record["content"]["body"] == "Human correction"
            assert [v["revision"] for v in history["history"]] == [3, 2, 1]
            assert history["proposals"][0]["state"] == "accepted"
            units = api("/api/units?state=confirmed")
            assert len(units) == 1 and units[0]["problem"] == "可移植性"
            peer = api("/api/units?state=candidate")[0]
            review = api("/api/units/" + peer["id"] + "/review?revision=2")
            assert review["history"][0]["claim"] == "First claim"
            assert review["comparisons"][0]["link"]["relation"] == "supplement"
            assert units[0]["quote"] in api("/api/items/" + units[0]["itemId"])["content"]
            for key, rows in tables.items():
                assert sorted(restored[key]) == sorted(rows), key
            print(
                "Backup roundtrip OK", {key: len(rows) for key, rows in tables.items()}
            )


def check_providers(binary: Path) -> None:
    with tempfile.TemporaryDirectory(prefix="Prism models ") as tmp, fixture() as port:
        for provider in ("deepseek", "minimax"):
            with service(binary, Path(tmp) / provider, model_fixture=(provider, port)) as api:
                sid, _ = sync_fixture(api, port)
                for _ in range(120):
                    items = api("/api/items?source_id=" + sid)
                    distilled = len(items) == 2 and all(i["summary"] == "本地模拟提炼" for i in items)
                    if distilled and (provider != "minimax" or api("/api/search/status")["indexed"] == 2):
                        break
                    time.sleep(0.5)
                else:
                    raise AssertionError(f"Local {provider} distillation or indexing failed")
            print(f"Frozen {provider} client with local chat fixture OK")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=DEFAULT_BIN)
    parser.add_argument("--legacy", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--incoming", type=Path)
    parser.add_argument("--providers", action="store_true", help="Also test both clients against localhost")
    args = parser.parse_args()
    if args.providers:
        check_providers(args.binary.resolve())
    run(
        args.binary.resolve(),
        args.legacy.resolve() if args.legacy else None,
        args.output,
        args.incoming,
    )
