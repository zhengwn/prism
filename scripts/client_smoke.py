"""Exercise the installed Codex MCP client with disposable homes and no model turns."""

from __future__ import annotations

import argparse
import json
import queue
import shutil
import subprocess
import tempfile
import threading
from contextlib import contextmanager
from itertools import count
from pathlib import Path
from typing import Any, Iterator

from package_smoke import DEFAULT_BIN, PROJECT_TOOLS, WIN, isolated_env, service, stop


def client_env(home: Path, data: Path) -> dict[str, str]:
    env = isolated_env(home)
    env.update(
        PRISM_DATA_DIR=str(data),
        CODEX_HOME=str(home),
        XDG_CONFIG_HOME=str(home / "config"),
        XDG_CACHE_HOME=str(home / "cache"),
        XDG_DATA_HOME=str(home / "data"),
        XDG_STATE_HOME=str(home / "state"),
        HTTP_PROXY="http://127.0.0.1:1",
        HTTPS_PROXY="http://127.0.0.1:1",
        NO_PROXY="localhost,127.0.0.1",
    )
    return env


@contextmanager
def codex_client(
    command: str, home: Path, data: Path, binary: Path, credential: str
) -> Iterator[Any]:
    env = client_env(home, data)
    env["PRISM_AGENT_TOKEN"] = credential
    # Use env_vars so the grant never appears in the config or command line.
    (home / "config.toml").write_text(
        "[analytics]\nenabled = false\n[mcp_servers.prism]\n"
        f"command = {json.dumps(str(binary), ensure_ascii=False)}\n"
        f'args = ["mcp", "--project", "--data-dir", {json.dumps(str(data), ensure_ascii=False)}]\n'
        'env_vars = ["PRISM_AGENT_TOKEN"]\nstartup_timeout_sec = 90\n',
        encoding="utf-8",
    )
    proc = subprocess.Popen(
        [command, "app-server", "--listen", "stdio://"],
        cwd=home,
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        start_new_session=not WIN,
    )
    replies: queue.Queue = queue.Queue()
    sequence = count(1)

    def reader() -> None:
        for line in proc.stdout:
            replies.put(json.loads(line))
        replies.put(None)

    thread = threading.Thread(target=reader, daemon=True)
    thread.start()

    def request(method: str, params: dict) -> dict:
        number = next(sequence)
        message = {"method": method, "params": params}
        if method != "initialized":
            message["id"] = number
        proc.stdin.write((json.dumps(message) + "\n").encode())
        proc.stdin.flush()
        if "id" not in message:
            return {}
        while True:
            response = replies.get(timeout=120)
            if response is None:
                raise RuntimeError(f"Codex stopped during {method}")
            if response.get("id") == number:
                if "error" in response:
                    raise RuntimeError(f"{method}: {response['error']['code']}")
                return response["result"]

    try:
        request(
            "initialize",
            {
                "clientInfo": {"name": "prism_trial", "version": "1"},
                "capabilities": {"experimentalApi": True},
            },
        )
        request("initialized", {})
        # A thread only establishes client registration. No turn/start or inference.
        session = request("thread/start", {"ephemeral": True, "cwd": str(home)})
        tid = session["thread"]["id"]
        inventory = request(
            "mcpServerStatus/list", {"threadId": tid, "serverName": "prism"}
        )
        assert (
            len(inventory["data"]) == 1
            and set(inventory["data"][0]["tools"]) == PROJECT_TOOLS
        ), "project inventory"

        def call(tool: str, args: dict, *, denied: bool = False) -> dict:
            result = request(
                "mcpServer/tool/call",
                {
                    "threadId": tid,
                    "server": "prism",
                    "tool": "prism_" + tool,
                    "arguments": args,
                },
            )
            assert bool(result.get("isError")) == denied, tool
            return {} if denied else result["structuredContent"]

        yield call
    finally:
        proc.stdin.close()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            stop(proc)
        thread.join(timeout=3)


def run(binary: Path) -> None:
    command = shutil.which("codex")
    if not command:
        raise RuntimeError("Codex CLI is required")
    with tempfile.TemporaryDirectory(prefix="Prism clients ") as folder:
        root = Path(folder).resolve()
        profile = root / "library"
        data = profile / ".prism"
        with service(binary, profile) as api:
            disabled = dict(
                distillation=False, vectors=False, answers=False, webhooks=False
            )
            assert api("/api/settings/privacy", disabled, "PUT") == disabled
            api("/api/notes", {"body": "FixturePrivate", "project": "Package"})
            a = api(
                "/api/agents",
                {"newProject": "Package", "mode": "direct", "name": "Writer"},
            )
            b = api(
                "/api/agents",
                {
                    "projectId": a["grant"]["projectId"],
                    "mode": "pending",
                    "name": "Reviewer",
                    "canSuggest": True,
                },
            )
            with codex_client(
                command, root / "writer", data, binary, a["token"]
            ) as write:
                args = {
                    "request_id": "build",
                    "task": "Packaging",
                    "body": "Check a clean machine",
                    "method": "Install offline",
                    "result": "Passed",
                    "verification": "macOS only",
                    "limitations": "Windows untested",
                }
                write("save_experience", {**args, "confirmed": True}, denied=True)
                record = write("save_experience", args)
                assert write("save_experience", args) == record
                assert record["state"] == "accepted"
                print("Codex writer: scoped tools, save and retry OK", flush=True)
            with codex_client(
                command, root / "reader", data, binary, b["token"]
            ) as read:
                key = record["id"]
                read(
                    "get_context",
                    {"task": "Packaging", "project_id": "other"},
                    denied=True,
                )
                assert (
                    read("get_context", {"task": "FixturePrivate"})["status"]
                    == "insufficient"
                )
                hit = read("get_context", {"task": "Packaging"})["records"][0]
                assert (
                    hit["id"] == key
                    and hit["content"]["limitations"] == "Windows untested"
                )
                draft = read(
                    "capture",
                    {"request_id": "draft", "task": "Packaging", "body": "Pending"},
                )
                assert draft["state"] == "pending"
                read("get_knowledge", {"record_id": draft["id"]}, denied=True)
                patch = {
                    "record_id": key,
                    "revision": 1,
                    "request_id": "edit",
                    "changes": {"body": "Recheck"},
                }
                proposal = read("update_knowledge", patch)
                api("/api/agent-proposals/" + proposal["proposalId"] + "/accept", {})
                assert (
                    read("get_knowledge", {"record_id": key})["record"]["content"][
                        "body"
                    ]
                    == "Recheck"
                )
                assert (
                    read("get_knowledge", {"record_id": key, "revision": 1})[
                        "currentRevision"
                    ]
                    == 2
                )
                assert len(read("list_experiences", {})["records"]) == 1
                assert (
                    read("update_knowledge", {**patch, "request_id": "outdated"})[
                        "state"
                    ]
                    == "conflict"
                )
                api("/api/agents/" + b["grant"]["id"], method="DELETE")
                read("get_context", {"task": "Packaging"}, denied=True)
                read(
                    "capture",
                    {"request_id": "new", "task": "After", "body": "Revocation"},
                    denied=True,
                )
                assert api("/api/processing")["used"] == 0
                assert api("/api/settings/privacy") == disabled
                print(
                    "Codex reviewer: private and pending isolation, retrieval, proposal, history and revocation OK"
                )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=DEFAULT_BIN)
    run(parser.parse_args().binary.resolve())
