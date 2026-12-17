"""Loopback auth middleware (v0.5.x).

The sidecar's HTTP API is reachable by ANY local process, so the Tauri
shell injects a per-app-run random token (`PRISM_API_TOKEN`) and the
middleware requires it on every request.

Two things are pinned down here:

* the token is enforced when it is configured, and the documented
  exemptions (`/health`, `OPTIONS` preflights) stay open;
* a *malformed* token is a plain 401, never a 500.

The second one is a regression: the middleware used to call
`hmac.compare_digest` directly on two `str` values, and CPython raises
`TypeError` when either string contains non-ASCII characters. An
unauthenticated caller could therefore crash the auth path (500 + stack
trace in the log) by sending `X-Prism-Token: ü`.
"""

from __future__ import annotations

import pytest
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient

from prism_sidecar.app import app

TOKEN = "test-token-abcdefghijklmnopqrstuvwxyz0123456789"


@pytest.fixture
async def client(monkeypatch):
    """A client against the app with the loopback token configured."""
    monkeypatch.setenv("PRISM_API_TOKEN", TOKEN)
    async with LifespanManager(app):
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://127.0.0.1:8765") as c:
            yield c


@pytest.fixture
async def open_client():
    """A client with NO token configured — the dev-mode path
    (`uv run prism-sidecar` without the env var), where the check is
    intentionally off."""
    async with LifespanManager(app):
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://127.0.0.1:8765") as c:
            yield c


# ----- token required -------------------------------------------------------

@pytest.mark.asyncio
async def test_missing_token_is_401(client):
    r = await client.get("/api/sources")
    assert r.status_code == 401


@pytest.mark.asyncio
async def test_wrong_token_is_401(client):
    r = await client.get("/api/sources", headers={"X-Prism-Token": "wrong"})
    assert r.status_code == 401


@pytest.mark.asyncio
async def test_correct_token_passes(client):
    r = await client.get("/api/sources", headers={"X-Prism-Token": TOKEN})
    assert r.status_code == 200


@pytest.mark.asyncio
async def test_token_via_query_string_is_rejected_outside_event_stream(client):
    r = await client.get(f"/api/sources?token={TOKEN}")
    assert r.status_code == 401


@pytest.mark.asyncio
async def test_token_via_query_string_passes_for_event_stream(client, monkeypatch):
    monkeypatch.setattr("prism_sidecar.app._SSE_HARD_TIMEOUT_SEC", 0)
    r = await client.get("/api/distill/status/stream", params={"token": TOKEN})
    assert r.status_code == 200
    assert r.text.startswith("data: ")


# ----- malformed tokens must be 401, not 500 --------------------------------

async def _raw_get(headers: list[tuple[bytes, bytes]], path: str = "/api/sources") -> int:
    """Issue a GET with hand-built raw header bytes.

    httpx refuses to put non-ASCII in a header value (it encodes to
    ASCII), but a raw socket has no such restriction — and Starlette
    decodes header values as latin-1, so a byte like ``\\xfc`` arrives
    at the middleware as the str ``'\\xfc'``. That is exactly the
    input that used to make ``hmac.compare_digest`` raise TypeError.
    """
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.1"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        "client": ("127.0.0.1", 54321),
        "server": ("testserver", 80),
    }
    sent: list[dict] = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    await app(scope, receive, send)
    return next(m["status"] for m in sent if m["type"] == "http.response.start")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "raw",
    [
        b"\xfc",            # latin-1 'ü' — a single high byte
        b"\xe6\x97\xa5",    # UTF-8 '日'
        b"\xfc" * 100,      # long + non-ASCII
    ],
)
async def test_non_ascii_token_header_is_401_not_500(client, raw):
    """Regression: `hmac.compare_digest` raises TypeError on non-ASCII
    `str`, which surfaced as an unhandled 500 — anyone who could reach
    the loopback port could crash the auth path at will."""
    status = await _raw_get([(b"host", b"127.0.0.1"), (b"x-prism-token", raw)])
    assert status == 401, f"non-ASCII token gave {status}, expected 401"


@pytest.mark.asyncio
async def test_non_ascii_token_in_query_string_is_401_not_500(client):
    """The query-string path CAN carry non-ASCII (it's percent-encoded)."""
    r = await client.get("/api/distill/status/stream", params={"token": "ü"})
    assert r.status_code == 401


@pytest.mark.asyncio
async def test_token_matches_helper_is_total():
    """Unit-level: the helper must return a bool for ANY input, never
    raise — that's the whole point of the fix."""
    from prism_sidecar.app import _token_matches

    assert _token_matches("abc", "abc") is True
    assert _token_matches("abc", "abd") is False
    assert _token_matches("", "abc") is False
    # The inputs that used to blow up `hmac.compare_digest`:
    assert _token_matches("ü", "abc") is False
    assert _token_matches("ü", "ü") is True
    assert _token_matches("日本語", "日本語") is True
    # Lone surrogate — not even UTF-8 encodable.
    assert _token_matches("\ud800", "abc") is False
    # Non-str inputs must not raise either.
    assert _token_matches(None, "abc") is False  # type: ignore[arg-type]
    assert _token_matches(123, "abc") is False  # type: ignore[arg-type]


@pytest.mark.asyncio
async def test_empty_token_is_401(client):
    r = await client.get("/api/sources", headers={"X-Prism-Token": ""})
    assert r.status_code == 401


@pytest.mark.asyncio
async def test_token_prefix_is_401(client):
    """Not a prefix match — the full token is required."""
    r = await client.get("/api/sources", headers={"X-Prism-Token": TOKEN[:-1]})
    assert r.status_code == 401


# ----- exemptions -----------------------------------------------------------

@pytest.mark.asyncio
async def test_health_is_exempt(client):
    """`/health` stays token-free so curl-level debugging still works."""
    r = await client.get("/health")
    assert r.status_code == 200


@pytest.mark.asyncio
async def test_options_preflight_passes_through(client):
    """CORS preflights never carry custom headers, so they must not be
    rejected by the token check."""
    r = await client.options("/api/sources")
    assert r.status_code != 401


# ----- dev mode (no token configured) ---------------------------------------

@pytest.mark.asyncio
async def test_no_token_env_means_no_auth_check(open_client):
    """Without `PRISM_API_TOKEN` the check is off — that's the dev path
    (`npm run sidecar:dev`), and the Tauri shell always sets it."""
    r = await open_client.get("/api/sources")
    assert r.status_code == 200


@pytest.mark.parametrize("origin", ["null", "https://example.org", "http://localhost:1421"])
async def test_untrusted_browser_cannot_write_in_dev_mode(open_client, origin):
    response = await open_client.post("/api/notes", headers={"Origin": origin}, json={"body": "blocked"})
    assert response.status_code == 403
    assert (await open_client.get("/api/notes")).json() == []


async def test_loopback_host_and_unambiguous_credentials(client):
    assert (await client.get("/health", headers={"Host": "example.org"})).status_code == 400
    headers = [("X-Prism-Token", TOKEN)] * 2
    assert (await client.get("/api/sources", headers=headers)).status_code == 401
    assert (await client.get("/health", headers=[("Origin", "tauri://localhost")] * 2)).status_code == 403


@pytest.mark.parametrize("origin", ["tauri://localhost", "http://tauri.localhost", "http://127.0.0.1:1420", "http://localhost:1420"])
async def test_trusted_webview_preflight_and_authenticated_read(client, origin):
    headers = {"Origin": origin, "Access-Control-Request-Method": "POST",
               "Access-Control-Request-Headers": "x-prism-token,content-type"}
    preflight = await client.options("/api/notes", headers=headers)
    assert preflight.status_code == 200 and preflight.headers["access-control-allow-origin"] == origin
    response = await client.get("/api/notes", headers={"Origin": origin, "X-Prism-Token": TOKEN})
    assert response.status_code == 200
