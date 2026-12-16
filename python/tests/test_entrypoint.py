"""Regression tests for the CLI entrypoint's bind-arg → banner propagation.

The lifespan banner reports its bind address from ``config.BIND_HOST`` /
``config.BIND_PORT``; ``main()`` must publish ``--host`` / ``--port`` into
the environment *before* uvicorn imports the app. The v0.5.0 banner
hardcoded ``127.0.0.1:8765`` and lied for any non-default bind.
"""

from __future__ import annotations

import os
from typing import Any

import pytest

from prism_sidecar.__main__ import SidecarServer, main


@pytest.fixture
def uvicorn_call(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    """Capture the effective server config without binding a socket."""
    captured: dict[str, Any] = {}

    def fake_run(server: SidecarServer) -> None:
        captured["app"] = server.config.app
        captured["env_host"] = os.environ.get("PRISM_BIND_HOST")
        captured["env_port"] = os.environ.get("PRISM_BIND_PORT")
        captured.update(vars(server.config))

    # Pre-seed so monkeypatch restores the caller's env after main() overwrites.
    monkeypatch.setenv("PRISM_BIND_HOST", "unset-by-test")
    monkeypatch.setenv("PRISM_BIND_PORT", "unset-by-test")
    monkeypatch.setattr(SidecarServer, "run", fake_run)
    return captured


def test_custom_bind_args_reach_env_and_uvicorn(monkeypatch: pytest.MonkeyPatch, uvicorn_call: dict[str, Any]) -> None:
    monkeypatch.setattr("sys.argv", ["prism-sidecar", "--host", "0.0.0.0", "--port", "9001"])
    main()
    assert uvicorn_call["env_host"] == "0.0.0.0"
    assert uvicorn_call["env_port"] == "9001"
    assert uvicorn_call["host"] == "0.0.0.0"
    assert uvicorn_call["port"] == 9001
    assert uvicorn_call["app"] == "prism_sidecar.app:app"


def test_default_bind_matches_cli_defaults(monkeypatch: pytest.MonkeyPatch, uvicorn_call: dict[str, Any]) -> None:
    monkeypatch.setattr("sys.argv", ["prism-sidecar"])
    main()
    assert uvicorn_call["env_host"] == "127.0.0.1"
    assert uvicorn_call["env_port"] == "8765"
    assert uvicorn_call["host"] == "127.0.0.1"
    assert uvicorn_call["port"] == 8765
    assert uvicorn_call["access_log"] is True


def test_authenticated_launch_omits_access_logs(monkeypatch, uvicorn_call):
    monkeypatch.setattr("sys.argv", ["prism-sidecar"])
    monkeypatch.setenv("PRISM_API_TOKEN", "test-token")
    main()
    assert uvicorn_call["access_log"] is False


@pytest.mark.asyncio
async def test_shutdown_wakes_idle_stream_before_uvicorn_drain(monkeypatch):
    import asyncio

    import uvicorn

    from prism_sidecar.app import distill_status_stream
    from prism_sidecar.progress import progress_store

    response = await distill_status_stream()
    stream = response.body_iterator
    assert "isRunning" in await anext(stream)
    before = progress_store.snapshot()

    async def drain(server, sockets=None):
        with pytest.raises(StopAsyncIteration):
            await asyncio.wait_for(anext(stream), 1)

    monkeypatch.setattr(uvicorn.Server, "shutdown", drain)
    await SidecarServer(uvicorn.Config("prism_sidecar.app:app")).shutdown()
    assert progress_store.snapshot() == before
