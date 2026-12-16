"""End-to-end API tests using FastAPI's TestClient (via asgi-lifespan)."""

from __future__ import annotations

import asyncio
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient, Response

from prism_sidecar import settings
from prism_sidecar.app import app
from prism_sidecar.fetchers.base import RawItem
from prism_sidecar.models import ContentType, Source, SourceKind


def _raw(url: str, title: str) -> RawItem:
    return RawItem(
        url=url, title=title, content=f"body {title}",
        published_at=datetime(2026, 6, 5, 10, 0, tzinfo=timezone.utc),
        content_type=ContentType.article,
    )


async def _wait_for_job(client, job_id: str, *, timeout: float = 5.0) -> dict:
    """Poll /api/sync/{job_id} until the job finishes.

    v0.2b made /api/sync return immediately with status=running,
    so any test that previously did `r = await client.post(...)`
    and then read `r.json()` to get the *final* result now needs
    to wait for the background pipeline to finish. This helper
    bounds the wait so a deadlock fails fast instead of hanging
    the whole test run.
    """
    import asyncio
    deadline = asyncio.get_event_loop().time() + timeout
    while True:
        r = await client.get(f"/api/sync/{job_id}")
        body = r.json()
        if body["status"] in {"done", "error", "cancelled"}:
            return body
        if asyncio.get_event_loop().time() >= deadline:
            raise AssertionError(f"job {job_id} did not finish within {timeout}s: {body}")
        await asyncio.sleep(0.05)


async def _post_sync_and_wait(client, path: str = "/api/sync") -> dict:
    """POST /api/sync (or /api/sync/{id}) and wait for the
    background pipeline to finish. Returns the final SyncResult
    body, equivalent to what the v0.2a synchronous route returned.
    """
    r = await client.post(path)
    assert r.status_code == 200, r.text
    initial = r.json()
    return await _wait_for_job(client, initial["jobId"])


class FakeFetcher:
    def __init__(self, items: list[RawItem]):
        self._items = items
        self.kind = SourceKind.rss

    async def fetch(self, source: Source, lookback_days: int = 7) -> list[RawItem]:
        return list(self._items)


@pytest.fixture
async def client(monkeypatch):
    # Default: no distiller.
    from prism_sidecar import config
    monkeypatch.setattr(config, "DEEPSEEK_API_KEY", None)
    monkeypatch.setattr(config, "is_distiller_configured", lambda: False)

    async with LifespanManager(app):
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://127.0.0.1:8765") as c:
            yield c


@pytest.mark.asyncio
async def test_health_endpoint(client):
    r = await client.get("/health")
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert "version" in body
    assert body["distillerConfigured"] is False
    assert "dbPath" in body


@pytest.mark.asyncio
async def test_sources_seeded_on_first_run(client):
    r = await client.get("/api/sources")
    assert r.status_code == 200
    sources = r.json()
    # v0.2b PoC: 5 RSS + 3 B 站 UP 主 = 8. The bilibili seeds must
    # come back with kind=bilibili and configJson.mid populated.
    assert len(sources) == 8
    ids = {s["id"] for s in sources}
    assert {
        "src_hn", "src_simon", "src_openai", "src_anthropic", "src_huggingface",
        "src_bili_zhidongxi", "src_bili_jiqizhixin", "src_bili_paperweekly",
    } <= ids
    # The 3 B 站 seeds must surface as bilibili kind + correct mid in config_json.
    # Mid values are verified against B 站 search API on 2026-06-16
    # (see fixtures.py for the verification command).
    by_id = {s["id"]: s for s in sources}
    for bid, expected_mid in [
        ("src_bili_zhidongxi", "31703119"),
        ("src_bili_jiqizhixin", "73414544"),
        ("src_bili_paperweekly", "368145665"),
    ]:
        src = by_id[bid]
        assert src["kind"] == "bilibili", f"{bid} kind={src['kind']!r}"
        assert src["configJson"]["mid"] == expected_mid, (
            f"{bid} mid={src['configJson'].get('mid')!r}"
        )


@pytest.mark.asyncio
async def test_create_and_delete_source(client):
    r = await client.post(
        "/api/sources",
        json={"name": "Custom", "kind": "rss", "url": "https://x", "enabled": True},
    )
    assert r.status_code == 200
    new_id = r.json()["id"]
    assert r.json()["name"] == "Custom"

    r = await client.delete(f"/api/sources/{new_id}")
    assert r.status_code == 200
    assert r.json() == {"ok": True}

    r = await client.get(f"/api/sources/{new_id}")
    assert r.status_code == 404


@pytest.mark.asyncio
async def test_deleted_seed_sources_stay_deleted_after_restart():
    async with LifespanManager(app):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8765") as client:
            sources = (await client.get("/api/sources")).json()
            assert sources
            for source in sources:
                response = await client.delete(f"/api/sources/{source['id']}")
                assert response.status_code == 200

    async with LifespanManager(app):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8765") as client:
            assert (await client.get("/api/sources")).json() == []


@pytest.mark.asyncio
async def test_patch_source(client):
    r = await client.patch(
        "/api/sources/src_simon",
        json={"name": "Renamed", "enabled": False, "configJson": {"foo": 1}},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["name"] == "Renamed"
    assert body["enabled"] is False
    assert body["configJson"] == {"foo": 1}


@pytest.mark.asyncio
async def test_redistill_response_identifies_its_progress_run(client, monkeypatch):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "test-key")
    response = await client.post("/api/distill/redistill")
    assert response.status_code == 200
    data = response.json()
    assert data["startedPending"] == 0
    assert data["sampleFailures"] == []
    assert data["keyInvalid"] is False
    assert data["background"] is True
    progress = await client.get("/api/distill/status")
    assert progress.json()["startedAt"] == data["startedAt"]


@pytest.mark.asyncio
async def test_items_have_bilingual_fields(client, monkeypatch):
    # Replace fetcher with deterministic data
    from prism_sidecar.fetchers import registry
    monkeypatch.setattr(
        registry, "get_fetcher",
        lambda src: FakeFetcher([_raw("https://example.com/api-test", "API Test")]),
    )
    r = await client.post("/api/sync/src_simon")
    assert r.status_code == 200
    initial = r.json()
    result = await _wait_for_job(client, initial["jobId"])
    assert result["status"] == "done", result
    assert result["sourcesDone"] == 1
    assert result["itemsNew"] >= 1

    r = await client.get("/api/items?source_id=src_simon&limit=5")
    assert r.status_code == 200
    items = r.json()
    assert any(it["url"] == "https://example.com/api-test" for it in items)

    sample = next(it for it in items if it["url"] == "https://example.com/api-test")
    # Bilingual fields
    assert "titleEn" in sample
    assert sample["titleEn"] == "API Test"
    assert "titleZh" in sample  # may be None since no distiller
    # Compat fields
    assert sample["title"] == "API Test"  # falls back to en
    assert "summaryEn" in sample
    assert "summary" in sample


@pytest.mark.asyncio
async def test_sidecar_start_uses_deepseek_model_from_tauri_marker(
    monkeypatch: pytest.MonkeyPatch, isolated_data_dir: Path,
) -> None:
    import respx

    model = "deepseek/deepseek-test-override"
    marker = isolated_data_dir / "active_provider.json"
    marker.write_text(json.dumps({"provider": "deepseek", "model": model}), encoding="utf-8")
    monkeypatch.setattr(settings, "ACTIVE_PROVIDER_PATH", marker)
    monkeypatch.setattr("prism_sidecar.app.DAILY_SYNC_ENABLED", False)
    monkeypatch.setenv("PRISM_ACTIVE_PROVIDER", "deepseek")
    monkeypatch.setenv("DEEPSEEK_API_KEY", "sk-test-only")
    monkeypatch.delenv("MINIMAX_API_KEY", raising=False)

    summary = json.dumps({"title_zh": "测试条目", "summary_zh": "测试摘要"})
    completion = AsyncMock(return_value={"choices": [{"message": {"content": summary}}]})
    monkeypatch.setitem(sys.modules, "litellm", SimpleNamespace(acompletion=completion))

    feed_url = "https://feed.example.test/rss.xml"
    feed = """<rss version="2.0"><channel><title>Test feed</title>
      <item><title>Test article</title><link>https://feed.example.test/article</link>
      <description>Source text for distillation.</description></item>
    </channel></rss>"""
    async with LifespanManager(app):
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8765") as client:
            settings_response = await client.get("/api/settings/llm")
            assert settings_response.status_code == 200
            assert settings_response.json()["model"] == model

            source = await client.post("/api/sources", json={"name": "Test feed", "kind": "rss", "url": feed_url})
            assert source.status_code == 200
            with respx.mock() as network:
                network.get(feed_url).mock(return_value=Response(200, text=feed))
                result = await _post_sync_and_wait(client, f"/api/sync/{source.json()['id']}")
                async with asyncio.timeout(5):
                    while (await client.get("/api/processing")).json()["distill"]["done"] != 1:
                        await asyncio.sleep(0.02)

    assert result["status"] == "done"
    assert result["itemsDistilled"] == 0
    completion.assert_awaited_once()
    assert completion.await_args is not None
    assert completion.await_args.kwargs["model"] == model


@pytest.mark.asyncio
async def test_items_limit_offset_and_search(client, monkeypatch):
    from prism_sidecar.fetchers import registry
    items_seed = [
        _raw(f"https://example.com/n{i}", f"Item {i} needle")
        for i in range(5)
    ] + [_raw("https://example.com/x", "Other stuff")]
    monkeypatch.setattr(registry, "get_fetcher", lambda src: FakeFetcher(items_seed))
    result = await _post_sync_and_wait(client, "/api/sync/src_simon")
    assert result["status"] == "done"

    r = await client.get("/api/items?q=needle&limit=2&offset=0")
    body = r.json()
    assert len(body) == 2
    assert all("needle" in it["titleEn"] for it in body)


@pytest.mark.asyncio
async def test_items_can_browse_and_search_beyond_the_first_200(client):
    from prism_sidecar import store

    source = await store.get_source("src_simon")
    assert source is not None
    archive_date = datetime(2026, 6, 1, tzinfo=timezone.utc)
    archive_ids = []
    for index in range(2):
        raw = RawItem(
            url=f"https://example.com/archive/{index}", title="旧知识 archival",
            content="Historical entry", published_at=archive_date,
        )
        archive_ids.append(await store.insert_item_from_raw(source, raw))

    for index in range(200):
        await store.insert_item_from_raw(source, RawItem(
            url=f"https://example.com/recent/{index}", title="Recent news",
            content="Recent entry", published_at=archive_date + timedelta(days=1),
        ))

    first_page = await client.get("/api/items", params={"limit": 200})
    assert first_page.status_code == 200
    assert len(first_page.json()) == 200
    assert not set(archive_ids).intersection(item["id"] for item in first_page.json())

    archive_page = await client.get("/api/items", params={"limit": 200, "offset": 200})
    assert archive_page.status_code == 200
    assert [item["id"] for item in archive_page.json()] == sorted(archive_ids)

    for offset, item_id in enumerate(sorted(archive_ids)):
        result = await client.get("/api/items", params={"q": "旧知识", "limit": 1, "offset": offset})
        assert result.status_code == 200
        assert [item["id"] for item in result.json()] == [item_id]


@pytest.mark.asyncio
async def test_sync_returns_409_on_concurrent(client, monkeypatch):
    from prism_sidecar.fetchers import registry

    # Use a slow fetcher so the first sync is still running when the
    # second hits.
    class SlowFetcher:
        kind = SourceKind.rss

        async def fetch(self, source, lookback_days: int = 7):
            import asyncio
            await asyncio.sleep(0.5)
            return [_raw("https://example.com/slow", "Slow")]

    monkeypatch.setattr(registry, "get_fetcher", lambda src: SlowFetcher())

    import asyncio
    t1, t2 = await asyncio.gather(
        client.post("/api/sync/src_simon"),
        client.post("/api/sync/src_openai"),
    )
    # Exactly one should be 200 and the other 409
    codes = sorted([t1.status_code, t2.status_code])
    assert codes == [200, 409], f"unexpected codes: {codes}"
    rejected = t1 if t1.status_code == 409 else t2
    assert "already running" in rejected.json()["detail"]


@pytest.mark.asyncio
async def test_sync_history_endpoint(client, monkeypatch):
    from prism_sidecar.fetchers import registry
    monkeypatch.setattr(
        registry, "get_fetcher",
        lambda src: FakeFetcher([_raw("https://example.com/hist", "Hist")]),
    )
    initial = await client.post("/api/sync/src_simon")
    job_id = initial.json()["jobId"]
    await _wait_for_job(client, job_id)
    r = await client.get("/api/sync/history?limit=10")
    assert r.status_code == 200
    history = r.json()
    assert len(history) >= 1
    assert any(e["sourceId"] == "src_simon" for e in history)


@pytest.mark.asyncio
async def test_sync_status_endpoint(client, monkeypatch):
    from prism_sidecar.fetchers import registry
    monkeypatch.setattr(
        registry, "get_fetcher",
        lambda src: FakeFetcher([_raw("https://example.com/status", "Status")]),
    )
    # v0.2b: /api/sync returns immediately with status=running.
    # The status endpoint should reflect that, and the finishedAt
    # field should be None until the pipeline settles.
    r = await client.post("/api/sync/src_simon")
    assert r.status_code == 200
    initial = r.json()
    job_id = initial["jobId"]
    assert initial["status"] == "running"
    assert initial["finishedAt"] is None
    # Wait for completion, then re-check.
    final = await _wait_for_job(client, job_id)
    assert final["status"] == "done"
    assert final["finishedAt"] is not None


@pytest.mark.asyncio
async def test_cancel_unknown_job_returns_404(client):
    r = await client.post("/api/sync/job_does_not_exist/cancel")
    assert r.status_code == 404


@pytest.mark.asyncio
async def test_cancel_finished_job_returns_409(client):
    """Cancelling a job that already completed is a no-op the
    UI shouldn't see as success — 409 with a useful message so
    the button can show 'already done' instead of flashing green.
    """
    from prism_sidecar.fetchers import registry
    monkeypatch_fetcher = registry.get_fetcher
    registry.get_fetcher = lambda src: FakeFetcher([])  # type: ignore[assignment]
    try:
        initial = await client.post("/api/sync/src_simon")
        job_id = initial.json()["jobId"]
        # Wait for it to actually finish so cancel hits 409.
        await _wait_for_job(client, job_id)
        r2 = await client.post(f"/api/sync/{job_id}/cancel")
        assert r2.status_code == 409
        assert "already" in r2.json()["detail"].lower()
    finally:
        registry.get_fetcher = monkeypatch_fetcher  # type: ignore[assignment]


class _SlowCancelFetcher:
    """A fetcher that sleeps long enough for a cancel request to
    land mid-run. The pipeline polls the cancel flag BETWEEN
    sources, so we need at least two sources to actually exercise
    the check; this one just hangs long enough on the first
    source to give the test time to fire the cancel HTTP call."""

    def __init__(self) -> None:
        self.kind = SourceKind.rss
        self.first_call_done = False

    async def fetch(self, source: Source, lookback_days: int = 7) -> list[RawItem]:
        import asyncio as _asyncio
        if not self.first_call_done:
            self.first_call_done = True
            # Sleep long enough for the test to POST /cancel.
            # The pipeline will still finish this source (we
            # don't interrupt in-flight fetches) but should bail
            # before processing the next one.
            await _asyncio.sleep(0.3)
        return [_raw(f"https://example.com/slow-{source.id}", f"Slow {source.name}")]


@pytest.mark.asyncio
async def test_cancel_marks_job_as_cancelled(client, monkeypatch):
    """User cancels mid-run: the response should eventually be
    `status=cancelled` with partial progress preserved."""
    import asyncio as _asyncio

    from prism_sidecar import app as appmod
    from prism_sidecar.fetchers import registry

    # Ensure we have at least two enabled sources so the pipeline
    # has somewhere to bail (the cancel check is between sources).
    r = await client.get("/api/sources")
    sources = {s["id"]: s for s in r.json()}
    if "src_second" not in sources:
        await client.post("/api/sources", json={
            "id": "src_second", "name": "Second", "kind": "rss", "url": "https://x", "enabled": True,
        })
    if not sources.get("src_second", {}).get("enabled"):
        await client.patch("/api/sources/src_second", json={"enabled": True})

    slow = _SlowCancelFetcher()
    monkeypatch.setattr(registry, "get_fetcher", lambda src: slow)

    # v0.2b: /api/sync returns immediately with status=running
    # and the pipeline runs in the background. We use the
    # returned jobId to poll for the result, and POST cancel
    # against the same id once we've confirmed the pipeline is
    # actually working on it.
    r = await client.post("/api/sync")
    assert r.status_code == 200
    job_id = r.json()["jobId"]
    # Tiny delay so the background task is mid-source by the
    # time we cancel — otherwise the cancel flag arrives before
    # the first source's fetch starts and the test degenerates
    # to a normal done run.
    await _asyncio.sleep(0.05)
    assert job_id in appmod._inflight_jobs, "job should be inflight right after POST"

    # Cancel it.
    r = await client.post(f"/api/sync/{job_id}/cancel")
    assert r.status_code == 200
    assert r.json()["cancelled"] is True

    # Wait for the sync to settle.
    result = await _wait_for_job(client, job_id)
    assert result["status"] == "cancelled", result
    # Sources-done is between 0 and total — we never know exactly
    # which side of the cancel check the slow source landed on,
    # but the run must NOT have walked the full list.
    assert 0 < result["sourcesDone"] < result["sourcesTotal"]
    # The inflight set must be clean now.
    assert job_id not in appmod._inflight_jobs


@pytest.mark.asyncio
async def test_sync_failure_counts_and_filtered_history(client, monkeypatch):
    from prism_sidecar.fetchers import registry
    from prism_sidecar.pipeline import sync

    broken = FakeFetcher([])
    broken.fetch = AsyncMock(side_effect=RuntimeError("offline"))
    monkeypatch.setattr(registry, "get_fetcher", lambda src: broken)
    failed = await _post_sync_and_wait(client, "/api/sync/src_openai")
    assert failed["failedFetch"] == 1 and failed["failedInsert"] == 0
    assert failed["status"] == "error"

    items = [_raw("https://example.com/pending", "A"), _raw("https://example.com/b", "B")]
    monkeypatch.setattr(registry, "get_fetcher", lambda src: FakeFetcher(items))
    model = SimpleNamespace(distill=AsyncMock(side_effect=RuntimeError("private model response")))
    monkeypatch.setattr(sync, "get_configured_distiller", lambda: model)
    insert = sync.insert_item_from_raw

    async def fail_second(source: Source, raw: RawItem, *, enqueue: bool) -> str:
        if raw.title == "B":
            raise RuntimeError("failed write")
        return await insert(source, raw, enqueue=enqueue)

    monkeypatch.setattr(sync, "insert_item_from_raw", fail_second)
    result = await _post_sync_and_wait(client, "/api/sync/src_simon")
    assert result["status"] == "error" and result["itemsNew"] == 1
    assert result["failedSources"] == 1
    assert result["failedInsert"] == 1 and result["failedDistill"] == 0
    assert "private model response" not in result["error"]
    assert "insert" in result["error"] and "distill" not in result["error"]
    counts = (await client.get("/api/processing")).json()["distill"]
    assert counts["queued"] + counts["running"] == 1
    monkeypatch.setattr(sync, "insert_item_from_raw", insert)
    monkeypatch.setattr(sync, "get_configured_distiller", lambda: None)
    retry = await _post_sync_and_wait(client, "/api/sync/src_simon")
    assert retry["status"] == "done" and retry["itemsNew"] == 1
    history = (await client.get("/api/sync/history?sourceId=src_simon&failuresOnly=true")).json()
    assert len(history) == 1
    assert history[0]["failedInsert"] == 1 and history[0]["failedDistill"] == 0
    assert history[0]["failedFetch"] == 0


@pytest.mark.asyncio
async def test_processing_and_backup_api(client, monkeypatch):
    from prism_sidecar.fetchers import registry

    text = "start " * 100 + "preciousbody"
    raw = _raw("https://example.org/backup", "Saved")
    raw.content = text
    monkeypatch.setattr(registry, "get_fetcher", lambda src: FakeFetcher([raw]))
    await _post_sync_and_wait(client, "/api/sync/src_simon")
    listing = (await client.get("/api/items?q=preciousbody")).json()
    assert len(listing) == 1 and not listing[0].get("content")
    item_id = listing[0]["id"]
    detail = (await client.get(f"/api/items/{item_id}")).json()
    assert detail["content"] == text

    limit = await client.post("/api/processing", json={"action": "limit", "dailyLimit": 7})
    assert limit.json()["dailyLimit"] == 7
    pause = await client.post("/api/processing", json={"action": "pause", "sourceId": "src_simon"})
    assert pause.json()["pausedSources"] == ["src_simon"]
    saved = (await client.post("/api/backups")).json()
    archive = json.loads(Path(saved["path"]).read_bytes())
    assert archive["version"] == 8
    await client.delete("/api/sources/src_simon")
    preview = await client.post("/api/backups/restore", json=archive)
    assert preview.json()["checksum"] == saved["checksum"]
    assert (await client.get(f"/api/items/{item_id}")).status_code == 404
    assert (await client.post("/api/backups/restore?confirm=wrong", json=archive)).status_code == 400
    result = await client.post("/api/backups/restore", params={"confirm": saved["checksum"]}, json=archive)
    assert result.status_code == 200 and Path(result.json()["path"]).is_file()
    assert (await client.get(f"/api/items/{item_id}")).json() == detail
    assert (await client.get("/api/processing")).json()["pausedSources"] == ["src_simon"]


@pytest.mark.asyncio
async def test_privacy_stops_external_work_but_local_qa_and_sync_remain(client, monkeypatch):
    from prism_sidecar import embeddings, search, store
    from prism_sidecar.fetchers import registry
    from prism_sidecar.pipeline import sync

    policy = dict(distillation=False, vectors=False, answers=False, webhooks=False)
    url = "/api/settings/privacy"
    assert all((await client.get(url)).json().values())
    assert (await client.put(url, json={"answers": False})).status_code == 422
    assert (await client.put(url, json=policy)).json() == policy
    monkeypatch.setenv("DEEPSEEK_API_KEY", "sk-test-only")
    monkeypatch.setattr(search, "available", lambda: True)
    embedding = AsyncMock()
    send = AsyncMock()
    model = AsyncMock()
    monkeypatch.setattr(embeddings, "embed_query", embedding)
    monkeypatch.setattr("prism_sidecar.webhooks._deliver_one", send)
    monkeypatch.setattr(sync, "get_configured_distiller", model)
    await store.create_webhook("https://example.org/hook", "test")
    monkeypatch.setattr(registry, "get_fetcher", lambda src: FakeFetcher([_raw("https://example.org/article", "Atlas")]))
    result = await _post_sync_and_wait(client, "/api/sync/src_simon")
    assert result["itemsNew"] == 1
    answer = (await client.post("/api/qa", json={"question": "Atlas"})).json()
    assert answer["reason"] == "local" and len(answer["evidence"]) == 1
    assert not (await client.get("/api/search/status")).json()["available"]
    assert (await client.get("/api/search/semantic?q=Atlas")).json() == []
    assert not (await client.post("/api/search/reindex")).json()["available"]
    assert (await client.post("/api/distill/redistill")).status_code == 409
    assert (await client.get("/api/processing")).json()["used"] == 0
    embedding.assert_not_called()
    model.assert_not_called()
    send.assert_not_called()
    await store.set_meta("outbound_choices", "broken")
    assert (await client.get(url)).json()==policy


@pytest.mark.asyncio
async def test_privacy_survives_restarts_and_restore_without_export(monkeypatch):
    choices = dict(distillation=True, vectors=False, answers=True, webhooks=False)
    async with LifespanManager(app), AsyncClient(transport=ASGITransport(app=app),base_url="http://127.0.0.1:8765") as client:
        archive = (await client.post("/api/backups")).json()
        await client.put("/api/settings/privacy",json=choices)
        blob = json.loads(Path(archive["path"]).read_bytes())
        response = await client.post("/api/backups/restore",params={"confirm":archive["checksum"]},json=blob)
        assert response.status_code == 200
    async with LifespanManager(app), AsyncClient(transport=ASGITransport(app=app),base_url="http://127.0.0.1:8765") as client:
        assert (await client.get("/api/settings/privacy")).json()==choices


@pytest.mark.asyncio
async def test_units_lifecycle_search_and_backup(client):
    from prism_sidecar import backups, store

    src = await store.create_source("Notes", "rss", "https://example.org/feed")
    raw = _raw("https://example.org/post", "Article")
    raw.content = "🙂 先保留请求编号，再重试。重复请求返回同一结果。"
    iid = await store.insert_item_from_raw(src, raw)
    draft = {"itemId": iid, "title": "安全重试", "claim": "使用同一编号", "kind": "method",
             "problem": "如何避免重复提交", "quote": "先保留请求编号，再重试。"}
    for bad in [{"quote": "unrelated"}, {"claim": " "}, {"state": "unknown"}, {"revision": 1}]:
        assert (await client.post("/api/units", json={**draft, **bad})).status_code == 422
    response = await client.post("/api/units", json=draft)
    assert response.status_code == 201, response.text
    unit = response.json()
    assert unit["revision"] == 1 and unit["startPos"] == 2 and unit["state"] == "candidate"
    assert (await client.post("/api/units", json=draft)).status_code == 409
    second = {**draft, "claim": "返回同一结果", "quote": "重复请求返回同一结果。"}
    assert (await client.post("/api/units", json=second)).status_code == 201
    assert len((await client.get("/api/units", params={"item_id": iid})).json()) == 2
    assert (await client.get("/api/units", params={"problem": "重复提交"})).json() == []
    assert len((await client.get("/api/units", params={"problem": draft["problem"]})).json()) == 2
    path = "/api/units/" + unit["id"]
    edit = {**draft, "revision": 1, "state": "confirmed", "limitations": "过期后失效"}
    changed = (await client.put(path, json=edit)).json()
    assert changed["revision"] == 2
    assert (await client.get("/api/units/problems")).json() == [
        {"problem": draft["problem"], "candidates": 1, "confirmed": 1}
    ]
    assert (await client.put(path, json=edit)).status_code == 409
    assert (await client.delete(path + "?revision=1")).status_code == 409
    assert (await client.delete("/api/sources/" + src.id)).status_code == 409
    params = {"q": "重复提交", "kind": "method", "state": "confirmed"}
    assert (await client.get("/api/units", params=params)).json() == [changed]

    info = await backups.create()
    assert info.units == 2
    blob = Path(info.path).read_bytes()
    bad = backups.verify(blob)
    bad.tables["knowledge_units"][0][10] = "forged"
    bad.sha256 = backups._digest(bad)
    with pytest.raises(ValueError):
        await backups.restore(bad.model_dump_json().encode(), bad.sha256)
    assert (await client.delete(path + "?revision=2")).status_code == 200
    await backups.restore(blob, info.checksum)
    assert (await client.get("/api/units", params=params)).json() == [changed]
    old = backups.verify(blob)
    old.tables.pop("agent_history")
    old.tables.pop("agent_proposals")
    old.tables.pop("agent_records")
    old.tables.pop("agent_projects")
    old.version = 3
    old.tables.pop("note_revisions")
    old.tables.pop("unit_history")
    old.tables.pop("unit_links")
    old.tables.pop("knowledge_units")
    old.sha256 = backups._digest(old)
    await backups.restore(old.model_dump_json().encode(), old.sha256)
    assert (await client.get("/api/units")).json() == []
    assert (await store.get_item_content(iid)) == raw.content
