"""Text embeddings via MiniMax (embo-01), for v0.5 semantic search.

MiniMax's embeddings endpoint is NOT OpenAI-compatible (litellm has no
handler for it), so we call it directly:

    POST {base}/embeddings
    { "model": "embo-01", "texts": [...], "type": "db" | "query" }
    -> { "vectors": [[...1536...], ...], "base_resp": { "status_code": 0 } }

`type` is asymmetric on purpose — MiniMax trains separate document ("db")
and "query" projections, so we embed stored items with "db" and search
queries with "query" for better retrieval.

Availability: semantic search only works when a MiniMax key is present in
the env (Tauri injects MINIMAX_API_KEY for the active provider). With no
key, `embeddings_available()` is False and callers fall back to FTS5.
"""

from __future__ import annotations

import os
from typing import Literal

import httpx

from prism_sidecar import _http
from prism_sidecar import settings as _settings

EMBED_MODEL = "embo-01"
# embo-01 returns fixed-width 1536-dim vectors. The vec0 table is created
# with this width, so it must match what the API returns.
EMBED_DIM = 1536
_FLOAT32_MAX = 3.4028234663852886e38
_DEFAULT_BASE = "https://api.minimaxi.com/v1"
# Cap texts per request. MiniMax accepts a batch; keep it modest so one
# failure doesn't sink a huge reindex and payloads stay small.
_BATCH = 32

EmbedKind = Literal["db", "query"]


class EmbeddingsUnavailable(RuntimeError):
    """Raised when no MiniMax key is configured (semantic search is off)."""


class EmbeddingError(RuntimeError):
    """A MiniMax embeddings call failed (network / API error)."""


def embeddings_available() -> bool:
    """True when a MiniMax key is in the env — the only thing embo-01 needs."""
    return bool(os.environ.get("MINIMAX_API_KEY"))


def _base_url() -> str:
    active = _settings.load_active_provider()
    override = active.get("base_url") if active["provider"] == "minimax" else None
    return _settings.resolve_base_url("minimax", override) or _DEFAULT_BASE


async def embed_texts(texts: list[str], *, kind: EmbedKind) -> list[list[float]]:
    """Embed a list of texts. `kind` is "db" (stored items) or "query".

    Returns one 1536-float vector per input, in order. Raises
    EmbeddingsUnavailable if no key, EmbeddingError on an API failure.
    """
    key = os.environ.get("MINIMAX_API_KEY")
    if not key:
        raise EmbeddingsUnavailable("MINIMAX_API_KEY not set")
    if not texts:
        return []

    url = f"{_base_url().rstrip('/')}/embeddings"
    headers = {"Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    out: list[list[float]] = []
    # Shared per-loop client (prism_sidecar._http) — embed_item runs once
    # per distilled item on the sync hot path, and each call used to pay
    # for a fresh connection pool + TLS handshake.
    client = _http.get_client()
    for i in range(0, len(texts), _BATCH):
        batch = texts[i : i + _BATCH]
        try:
            resp = await client.post(
                url,
                headers=headers,
                json={"model": EMBED_MODEL, "texts": batch, "type": kind},
                timeout=30.0,
            )
            resp.raise_for_status()
            body = resp.json()
        except httpx.HTTPStatusError as exc:
            raise EmbeddingError(
                f"MiniMax embeddings request failed (HTTP {exc.response.status_code})"
            ) from None
        except (httpx.RequestError, httpx.InvalidURL, ValueError) as exc:
            raise EmbeddingError(
                f"MiniMax embeddings request failed ({type(exc).__name__})"
            ) from None

        if not isinstance(body, dict):
            raise EmbeddingError("MiniMax embeddings returned an unexpected shape")
        base_resp = body.get("base_resp")
        if base_resp is None:
            base_resp = {}
        if not isinstance(base_resp, dict):
            raise EmbeddingError("MiniMax embeddings returned an unexpected status")
        status = base_resp.get("status_code")
        if status not in (0, None):
            detail = f"{status}: {base_resp.get('status_msg', 'unknown')}".replace(key, "[redacted]")
            raise EmbeddingError(f"MiniMax embeddings error {detail}")
        vectors = body.get("vectors")
        if not isinstance(vectors, list) or len(vectors) != len(batch):
            raise EmbeddingError("MiniMax embeddings returned an unexpected shape")
        for vector in vectors:
            if not isinstance(vector, list) or len(vector) != EMBED_DIM or any(
                type(value) not in (int, float) or not -_FLOAT32_MAX <= value <= _FLOAT32_MAX
                for value in vector
            ):
                raise EmbeddingError("MiniMax embeddings returned an invalid vector")
        out.extend(vectors)
    return out


async def embed_query(text: str) -> list[float]:
    """Embed a single search query (uses the "query" projection)."""
    vecs = await embed_texts([text], kind="query")
    return vecs[0]


__all__ = [
    "EMBED_MODEL",
    "EMBED_DIM",
    "EmbedKind",
    "EmbeddingsUnavailable",
    "EmbeddingError",
    "embeddings_available",
    "embed_texts",
    "embed_query",
]
