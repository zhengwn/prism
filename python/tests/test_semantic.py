"""Semantic search (v0.5): reindex + KNN over sqlite-vec, fake embedder.

Uses a deterministic marker-based fake embedder so KNN ordering is
predictable, against the REAL sqlite-vec vec0 table (loaded by init_db).
No network / MiniMax key involved.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from pathlib import Path

import aiosqlite
import pytest
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient

from prism_sidecar import embeddings as emb
from prism_sidecar import search, store
from prism_sidecar.app import app
from prism_sidecar.db import close_db, init_db, vec_available
from prism_sidecar.distillers.base import DistilledItem
from prism_sidecar.fetchers.base import RawItem
from prism_sidecar.models import ContentType, ItemStatus, Source

MARKERS = ["alpha", "beta", "gamma"]


def _marker_vec(text: str) -> list[float]:
    """One-hot-ish vector keyed on which marker word the text contains, so
    a query for 'alpha …' is nearest to the alpha item."""
    v = [0.0] * emb.EMBED_DIM
    for i, m in enumerate(MARKERS):
        if m in text:
            v[i] = 1.0
            return v
    v[emb.EMBED_DIM - 1] = 1.0
    return v


async def _fake_embed(texts, *, kind):  # noqa: ANN001 - test double
    return [_marker_vec(t) for t in texts]


def _raw(url: str, title: str) -> RawItem:
    return RawItem(
        url=url, title=title, content=f"body {title}",
        published_at=datetime(2026, 6, 5, tzinfo=timezone.utc),
        content_type=ContentType.article,
    )


@pytest.fixture
async def indexed(monkeypatch):
    """A source with three distilled items (alpha/beta/gamma), a working
    fake embedder, and embeddings marked available."""
    monkeypatch.setattr(emb, "embed_texts", _fake_embed)
    monkeypatch.setattr(emb, "embeddings_available", lambda: True)

    await init_db()
    src = await store.create_source("S", "rss", "https://x")
    ids = {}
    for m in MARKERS:
        iid = await store.insert_item_from_raw(src, _raw(f"https://ex/{m}", f"{m} title"))
        await store.update_item_distilled(
            iid, DistilledItem(title_zh=f"{m} 标题", summary_zh=f"{m} 摘要")
        )
        ids[m] = iid
    return src, ids


# ----- reindex + KNN -------------------------------------------------------

@pytest.mark.asyncio
async def test_vec_table_available(indexed):
    assert vec_available() is True


@pytest.mark.asyncio
async def test_reindex_embeds_all_distilled(indexed):
    res = await search.reindex_missing()
    assert res["available"] is True
    assert res["indexed"] == 3
    assert res["remaining"] == 0
    assert await store.count_vectors() == 3
    # Idempotent — nothing left to do on a second pass.
    again = await search.reindex_missing()
    assert again["indexed"] == 0


@pytest.mark.asyncio
async def test_semantic_search_ranks_by_marker(indexed):
    _, ids = indexed
    await search.reindex_missing()
    hits = await search.semantic_search("alpha please", limit=3)
    assert hits, "expected at least one hit"
    assert hits[0].id == ids["alpha"]  # nearest neighbour is the alpha item


@pytest.mark.asyncio
async def test_semantic_search_source_filter(indexed):
    src, ids = indexed
    await search.reindex_missing()
    # A second source with its own alpha item.
    src2 = await store.create_source("S2", "rss", "https://y")
    other = await store.insert_item_from_raw(src2, _raw("https://y/a", "alpha two"))
    await store.update_item_distilled(other, DistilledItem(title_zh="alpha 二", summary_zh="alpha"))
    await search.embed_item(other)

    hits = await search.semantic_search("alpha", limit=10, source_id=src2.id)
    assert [h.id for h in hits] == [other]


@pytest.mark.asyncio
async def test_semantic_search_tag_filter(indexed):
    """The semantic path must honour the tag filter, exactly like the FTS
    path does. It used to be missing: `list_items` filtered by tag but
    `semantic_search` ignored it, so the same inbox filter meant two
    different things depending on the search mode."""
    _, ids = indexed
    await search.reindex_missing()
    # Tag only the beta item.
    await store.add_item_tag(ids["beta"], "keepme")

    # Without the filter: all three items are candidates.
    hits = await search.semantic_search("alpha", limit=10)
    assert len(hits) == 3

    # With the filter: only the tagged one survives.
    hits = await search.semantic_search("alpha", limit=10, tag="keepme")
    assert [h.id for h in hits] == [ids["beta"]]

    # A tag nobody has: empty result, not "everything".
    hits = await search.semantic_search("alpha", limit=10, tag="nosuchtag")
    assert hits == []


@pytest.mark.asyncio
async def test_semantic_search_tag_filter_combines_with_source_and_status(indexed):
    """The three filters compose — a match must satisfy ALL of them."""
    src, ids = indexed
    await search.reindex_missing()
    await store.add_item_tag(ids["alpha"], "t1")
    await store.add_item_tag(ids["gamma"], "t1")

    # tag + status: alpha is 'unread' by default, gamma too — narrow by
    # source to prove the AND composition.
    hits = await search.semantic_search(
        "alpha", limit=10, source_id=src.id, status="unread", tag="t1"
    )
    assert {h.id for h in hits} == {ids["alpha"], ids["gamma"]}

    # Adding a status that matches nothing empties the set.
    hits = await search.semantic_search(
        "alpha", limit=10, source_id=src.id, status="archived", tag="t1"
    )
    assert hits == []


@pytest.mark.asyncio
async def test_semantic_search_filters_before_ranking_and_pages_distance_ties(
    indexed: tuple[Source, dict[str, str]],
) -> None:
    src, ids = indexed
    await search.reindex_missing()
    for marker in ("beta", "gamma"):
        await store.add_item_tag(ids[marker], "keepme")
        await store.update_item_status(ids[marker], ItemStatus.starred)

    # More unfiltered near neighbors than the old first-page window of 200.
    other = await store.create_source("Other", "rss", "https://other.example")
    nearest_vector = _marker_vec("alpha")
    for i in range(201):
        item_id = await store.insert_item_from_raw(other, _raw(f"https://other.example/{i}", "nearby"))
        assert await store.upsert_item_vector(item_id, nearest_vector)

    filters = {"source_id": src.id, "status": "starred", "tag": "keepme"}
    expected = sorted((ids["beta"], ids["gamma"]))
    hits = await search.semantic_search("alpha", limit=50, **filters)
    assert [item.id for item in hits] == expected

    first = await search.semantic_search("alpha", limit=1, **filters)
    second = await search.semantic_search("alpha", limit=1, offset=1, **filters)
    assert [item.id for item in first + second] == expected
    assert await search.semantic_search("alpha", limit=1, offset=2, **filters) == []


@pytest.mark.asyncio
async def test_embed_item_keeps_index_fresh(indexed):
    src, _ = indexed
    assert await store.count_vectors() == 0  # nothing indexed yet
    new_id = await store.insert_item_from_raw(src, _raw("https://ex/d", "delta title"))
    await store.update_item_distilled(new_id, DistilledItem(title_zh="delta", summary_zh="d"))
    ok = await search.embed_item(new_id)
    assert ok is True
    assert await store.count_vectors() == 1


@pytest.mark.asyncio
async def test_source_delete_cleans_vectors_even_if_an_embedding_is_in_flight(
    indexed: tuple[Source, dict[str, str]], monkeypatch: pytest.MonkeyPatch,
) -> None:
    src, ids = indexed
    await search.reindex_missing()

    async def embed_while_source_is_deleted(texts: list[str], *, kind: emb.EmbedKind) -> list[list[float]]:
        assert await store.delete_source(src.id)
        return await _fake_embed(texts, kind=kind)

    monkeypatch.setattr(emb, "embed_texts", embed_while_source_is_deleted)

    assert not await search.embed_item(ids["alpha"])
    assert await store.count_vectors() == 0


@pytest.mark.asyncio
async def test_startup_removes_orphan_vectors_and_preserves_existing_items(
    indexed: tuple[Source, dict[str, str]], isolated_data_dir: Path,
) -> None:
    src, _ = indexed
    await search.reindex_missing()
    other = await store.create_source("Other", "rss", "https://other.example")
    surviving_id = await store.insert_item_from_raw(other, _raw("https://other.example/a", "alpha title"))
    await store.upsert_item_vector(surviving_id, _marker_vec("alpha"))
    assert await store.count_vectors() == 4

    # Simulate a connection that predates the vector cleanup trigger.
    # It can delete data without loading the optional extension.
    await close_db()
    async with aiosqlite.connect(isolated_data_dir / "data.db") as previous_db:
        await previous_db.execute("PRAGMA foreign_keys = ON")
        await previous_db.execute("DELETE FROM sources WHERE id = ?", (src.id,))
        await previous_db.commit()

    await init_db()
    assert await store.count_vectors() == 1
    hits = await search.semantic_search("alpha")
    assert [item.id for item in hits] == [surviving_id]


# ----- unavailable path ----------------------------------------------------

@pytest.mark.asyncio
async def test_unavailable_without_key(monkeypatch):
    monkeypatch.setattr(emb, "embeddings_available", lambda: False)
    await init_db()
    assert search.available() is False
    assert await search.semantic_search("anything") == []
    res = await search.reindex_missing()
    assert res["available"] is False
    assert "reason" in res


# ----- API -----------------------------------------------------------------

@pytest.fixture
async def client(monkeypatch):
    monkeypatch.setattr(emb, "embed_texts", _fake_embed)
    monkeypatch.setattr(emb, "embeddings_available", lambda: True)
    async with LifespanManager(app):
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://127.0.0.1:8765") as c:
            yield c


async def _seed(client) -> dict:
    r = await client.post("/api/sources", json={"name": "S", "kind": "rss", "url": "https://x"})
    src_id = r.json()["id"]
    await init_db()
    ids = {}
    for m in MARKERS:
        iid = await store.insert_item_from_raw(
            await store.get_source(src_id), _raw(f"https://ex/{m}", f"{m} title")
        )
        await store.update_item_distilled(iid, DistilledItem(title_zh=f"{m} 标题", summary_zh=m))
        ids[m] = iid
    return ids


async def _wait_indexed(client: AsyncClient) -> None:
    async with asyncio.timeout(5):
        while (await client.get("/api/search/status")).json()["pending"]:
            await asyncio.sleep(0.02)


@pytest.mark.asyncio
async def test_api_status_reindex_semantic(client):
    ids = await _seed(client)

    r = await client.get("/api/search/status")
    st = r.json()
    assert st["available"] is True and st["pending"] == 3 and st["indexed"] == 0

    r = await client.post("/api/search/reindex")
    assert r.json()["queued"] == 3
    await _wait_indexed(client)

    r = await client.get("/api/search/status")
    assert r.json()["indexed"] == 3 and r.json()["pending"] == 0

    r = await client.get("/api/search/semantic", params={"q": "gamma", "limit": 3})
    assert r.status_code == 200
    assert r.json()[0]["id"] == ids["gamma"]


@pytest.mark.asyncio
async def test_api_semantic_empty_when_unavailable(client, monkeypatch):
    await _seed(client)
    monkeypatch.setattr(emb, "embeddings_available", lambda: False)
    r = await client.get("/api/search/semantic", params={"q": "alpha"})
    assert r.status_code == 200
    assert r.json() == []


@pytest.mark.asyncio
async def test_api_semantic_returns_recoverable_status_on_embedding_error(client, monkeypatch):
    async def unavailable(text: str) -> list[float]:
        raise emb.EmbeddingError("provider unavailable")

    monkeypatch.setattr(emb, "embed_query", unavailable)
    response = await client.get("/api/search/semantic", params={"q": "alpha"})
    assert response.status_code == 503


@pytest.mark.asyncio
async def test_api_semantic_applies_tag_filter(client):
    """The HTTP layer must pass `tag` through to the store — the route
    used to accept no `tag` param at all, so the query string was
    silently ignored."""
    ids = await _seed(client)
    await client.post("/api/search/reindex")
    await _wait_indexed(client)

    # Tag one item.
    r = await client.post(f"/api/items/{ids['alpha']}/tags", json={"tag": "keepme"})
    assert r.status_code == 200

    # No tag filter → all three.
    r = await client.get("/api/search/semantic", params={"q": "alpha", "limit": 10})
    assert r.status_code == 200
    assert len(r.json()) == 3

    # With the tag filter → only the tagged item.
    r = await client.get(
        "/api/search/semantic", params={"q": "alpha", "limit": 10, "tag": "keepme"}
    )
    assert r.status_code == 200
    assert [i["id"] for i in r.json()] == [ids["alpha"]]

    # An unknown tag → empty, not "everything".
    r = await client.get(
        "/api/search/semantic", params={"q": "alpha", "limit": 10, "tag": "nope"}
    )
    assert r.status_code == 200
    assert r.json() == []


# ----- Pagination ------------------------------------------------------------

@pytest.mark.asyncio
async def test_semantic_search_offset_pages_through_the_result_set(indexed):
    """The semantic path must page like `list_items` does.

    The inbox used to fetch one hard 200-item page; with the semantic
    mode the KNN result set was capped the same way and nothing could
    reach the tail.
    """
    _, ids = indexed
    await search.reindex_missing()

    first = await search.semantic_search("alpha", limit=2)
    assert len(first) == 2
    second = await search.semantic_search("alpha", limit=2, offset=2)
    assert len(second) == 1  # only three items are indexed

    # The pages must not overlap.
    first_ids = {h.id for h in first}
    second_ids = {h.id for h in second}
    assert not (first_ids & second_ids)
    assert first_ids | second_ids == set(ids.values())


@pytest.mark.asyncio
async def test_api_semantic_accepts_offset(indexed, client):
    """GET /api/search/semantic must accept `offset` like GET /api/items
    does, so both search modes page the same way."""
    await search.reindex_missing()
    resp = await client.get("/api/search/semantic", params={"q": "alpha", "limit": 2})
    assert resp.status_code == 200
    page1 = resp.json()
    assert len(page1) == 2

    resp2 = await client.get(
        "/api/search/semantic", params={"q": "alpha", "limit": 2, "offset": 2}
    )
    assert resp2.status_code == 200
    page2 = resp2.json()
    assert len(page2) == 1
    assert not ({i["id"] for i in page1} & {i["id"] for i in page2})


@pytest.mark.asyncio
async def test_query_and_index_share_daily_limit(client):
    await _seed(client)
    await client.post("/api/processing", json={"action": "limit", "dailyLimit": 1})
    assert (await client.get("/api/search/semantic?q=alpha")).status_code == 200
    assert (await client.get("/api/search/semantic?q=beta")).status_code == 429
    assert (await client.get("/api/items?q=alpha")).status_code == 200
    assert (await client.get("/api/processing")).json()["used"] == 1
