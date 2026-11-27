"""Offline tests of the MiniMax embeddings HTTP contract."""

import json

import httpx
import pytest
import respx

from prism_sidecar import embeddings, settings

_URL = "https://embed.example.com/v1/embeddings"
_KEY = "test-minimax-key"


@pytest.fixture
def minimax(monkeypatch):
    monkeypatch.setenv("MINIMAX_API_KEY", _KEY)
    monkeypatch.setenv("MINIMAX_API_BASE", "https://other.example.com/v1")
    monkeypatch.setattr(
        settings, "load_active_provider",
        lambda: {"provider": "minimax", "base_url": "https://embed.example.com/v1/"},
    )


@respx.mock
async def test_uses_active_minimax_url_and_returns_valid_vector(minimax):
    vector = [0.1] * embeddings.EMBED_DIM
    route = respx.post(_URL).mock(
        return_value=httpx.Response(200, json={"vectors": [vector]}),
    )

    assert await embeddings.embed_query("test") == vector
    request = route.calls.last.request
    assert json.loads(request.content) == {
        "model": embeddings.EMBED_MODEL, "texts": ["test"], "type": "query",
    }


@pytest.mark.parametrize("body", [
    b"<html>Unavailable</html>",
    b"[]",
    b'{"base_resp": [1]}',
    b'{"vectors": [[0]]}',
    json.dumps({"vectors": [[1e100] * embeddings.EMBED_DIM]}).encode(),
])
@respx.mock
async def test_invalid_provider_payload_raises_embedding_error(minimax, body):
    respx.post(_URL).mock(return_value=httpx.Response(200, content=body))

    with pytest.raises(embeddings.EmbeddingError):
        await embeddings.embed_query("test")


@respx.mock
async def test_provider_error_does_not_expose_api_key(minimax):
    respx.post(_URL).mock(return_value=httpx.Response(200, json={
        "base_resp": {"status_code": 1004, "status_msg": f"Invalid key {_KEY}"},
    }))

    with pytest.raises(embeddings.EmbeddingError) as error:
        await embeddings.embed_query("test")

    assert _KEY not in str(error.value)
    assert "1004" in str(error.value)
