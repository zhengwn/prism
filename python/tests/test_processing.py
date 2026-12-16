"""Durable processing, publication before AI completion and backup safety."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from prism_sidecar import backups, store
from prism_sidecar.db import close_db, get_read_db, init_db
from prism_sidecar.distillers.base import DistilledItem
from prism_sidecar.fetchers import registry
from prism_sidecar.fetchers.base import RawItem
from prism_sidecar.models import ContentType, ItemStatus, Source
from prism_sidecar.pipeline import orchestrator, sync
from prism_sidecar.pipeline.processing import Control, Processor, retry_tasks
from prism_sidecar.store._tx import write_transaction

pytestmark = pytest.mark.asyncio


def raw(name: str) -> RawItem:
    return RawItem(
        url="https://example.org/" + name,
        title=name,
        content="x " * 500 + "深层索引测试",
        published_at=datetime.now(timezone.utc),
        content_type=ContentType.article,
    )


async def wait_count(worker: Processor, state: str, count: int) -> None:
    async with asyncio.timeout(6):
        while getattr((await worker.status()).distill, state) != count:
            await asyncio.sleep(0.02)


async def test_stalled_model_does_not_block_collection_and_cancel_retry(monkeypatch):
    await init_db()
    sources = [await store.create_source(name, "rss", "https://example.org/" + name) for name in ("one", "two")]
    entered = asyncio.Event()

    async def hang(item: RawItem) -> DistilledItem:
        entered.set()
        await asyncio.Event().wait()
        raise TimeoutError

    async def fetch(source: Source, lookback_days: int) -> list[RawItem]:
        if source == sources[1]:
            await entered.wait()
        return [raw(source.name)]

    monkeypatch.setattr(registry, "get_fetcher", lambda src: SimpleNamespace(fetch=fetch))
    model = SimpleNamespace(distill=hang)
    monkeypatch.setattr(sync, "get_configured_distiller", lambda: model)
    worker = Processor()
    await worker.start()
    try:
        job = await store.create_job(None, sources_total=2)
        result = await asyncio.wait_for(orchestrator._run_pipeline_for_sources([s.id for s in sources], job), 5)
        assert result.items_new == 2 and entered.is_set()
        assert len(await store.list_items(q="深层索引")) == 2
        await worker.control(Control(action="cancel"))
        await wait_count(worker, "cancelled", 2)
        await worker.control(Control(action="pause", source_id=sources[0].id))
        tasks = await retry_tasks(10, 0)
        assert len(tasks) == 2
        task = next(row for row in tasks if row.source == "one")
        assert task.model_dump(by_alias=True)["itemId"] == task.item_id
        with pytest.raises(HTTPException) as missing:
            await worker.control(Control(action="retryTask"))
        assert missing.value.status_code == 422
        cmd = Control(action="retryTask", itemId=task.item_id, stage=task.stage)
        await worker.control(cmd)
        assert [row.source for row in await retry_tasks(10, 0)] == ["two"]
        with pytest.raises(HTTPException) as stale:
            await worker.control(cmd)
        assert stale.value.status_code == 409
        model.distill = AsyncMock(return_value=DistilledItem("标题", "摘要"))
        await worker.control(Control(action="retry"))
        await wait_count(worker, "done", 1)
        assert model.distill.await_args.args[0].title == "two"
        await worker.control(Control(action="resume", source_id=sources[0].id))
        await wait_count(worker, "done", 2)
        assert (await worker.status()).embed.queued == 2
    finally:
        await worker.stop()


async def test_restart_after_abrupt_exit_skips_completed_work(monkeypatch, isolated_data_dir):
    # Exit with a live connection, one finished task and one uncommitted model response.
    program = """
import asyncio, os
from datetime import datetime, timezone
from prism_sidecar import store
from prism_sidecar.db import init_db
from prism_sidecar.distillers.base import DistilledItem
from prism_sidecar.fetchers.base import RawItem
from prism_sidecar.models import ContentType
from prism_sidecar.pipeline import sync
from prism_sidecar.pipeline.processing import Processor
class Model:
    async def distill(self, raw):
        if raw.title == 'second':
            os._exit(23)
        return DistilledItem('first done','summary')
async def main():
    await init_db()
    s=await store.create_source('feed','rss','https://example.com')
    for title in ['first','second']:
        await store.insert_item_from_raw(s, RawItem('https://example.com/'+title,title,'body',
            datetime.now(timezone.utc),ContentType.article), enqueue=True)
    sync.get_configured_distiller=Model
    worker=Processor()
    await worker.start()
    await asyncio.sleep(5)
asyncio.run(main())
"""
    proc = await asyncio.to_thread(
        subprocess.run,
        [sys.executable, "-c", program],
        timeout=10,
        env={**os.environ, "PRISM_DATA_DIR": str(isolated_data_dir)},
    )
    assert proc.returncode == 23
    await init_db()
    model = SimpleNamespace(distill=AsyncMock(return_value=DistilledItem("second done", "summary")))
    monkeypatch.setattr(sync, "get_configured_distiller", lambda: model)
    worker = Processor()
    await worker.start()
    try:
        await wait_count(worker, "done", 2)
        model.distill.assert_awaited_once()
        assert model.distill.await_args.args[0].title == "second"
        assert len(await store.list_items()) == 2
    finally:
        await worker.stop()


async def test_limit_backoff_and_batch_retry(monkeypatch):
    await init_db()
    src = await store.create_source("S", "rss", "https://example.org")
    await store.insert_item_from_raw(src, raw("a"), enqueue=True)
    model = SimpleNamespace(distill=AsyncMock(side_effect=TimeoutError))
    monkeypatch.setattr(sync, "get_configured_distiller", lambda: model)
    worker = Processor()
    await worker.control(Control(action="limit", daily_limit=1))
    await worker.start()
    try:
        for attempt in range(1, 4):
            async with asyncio.timeout(5):
                while not await get_read_db().execute_fetchall(
                    "SELECT 1 FROM processing WHERE attempts=? AND error='TimeoutError' AND state!='running'",
                    (attempt,),
                ):
                    await asyncio.sleep(0.025)
            async with write_transaction() as tx:
                await tx.execute("UPDATE processing SET next_try=0")
            assert await worker._claim("distill") is None
            assert (await worker.status()).used == attempt
            await worker.control(Control(action="limit", daily_limit=attempt + 1))
        assert (await worker.status()).distill.failed == 1
        model.distill = AsyncMock(return_value=DistilledItem("ok", "ok"))
        await worker.control(Control(action="retry"))
        await wait_count(worker, "done", 1)
        assert (await worker.status()).used == 4
    finally:
        await worker.stop()


async def test_backup_roundtrip_empty_directory_and_corruption(tmp_path: Path, monkeypatch):
    await init_db()
    src = await store.create_source("Feed", "rss", "https://example.org", config_json={"limit": 5})
    iid = await store.insert_item_from_raw(src, raw("hello"))
    await store.update_item_distilled(iid, DistilledItem("标题", "摘要", ["要点"], ["自动"]))
    await store.update_item_status(iid, ItemStatus.starred)
    await store.add_item_tag(iid, "收藏")
    await store.create_webhook("https://example.org/hooks", "never-export-this")
    await store.set_meta("secret", "never-export-this")
    before = await store.get_item(iid)
    source_before = await store.get_source(src.id)
    await store.create_source(
        "Private", "rss", "https://feed.test/?token=never-export-this", config_json={"apiKey": "never-export-this"}
    )
    info = await backups.create()
    blob = Path(info.path).read_bytes()
    assert b"never-export-this" not in blob
    assert (await backups.restore(blob, None)).tags == 1
    await close_db()
    empty = tmp_path / "clean"
    empty.mkdir()
    await init_db(empty / "data.db")
    await backups.restore(blob, info.checksum)
    assert await store.get_source(src.id) == source_before
    assert await store.get_item(iid) == before
    assert (await store.list_items(q="深层索引"))[0].id == iid
    assert (await store.get_item_content(iid)).endswith("深层索引测试")
    assert not await store.list_webhooks()
    broken = json.loads(blob)
    broken["tables"]["items"][0][3] = "changed"
    for corrupt in (blob[:20], json.dumps(broken).encode()):
        with pytest.raises(ValueError):
            await backups.restore(corrupt, info.checksum)
        assert await store.get_item(iid) == before
    monkeypatch.setattr(backups, "_fts_upsert", AsyncMock(side_effect=RuntimeError("disk full")))
    with pytest.raises(RuntimeError):
        await backups.restore(blob, info.checksum)
    assert await store.get_item(iid) == before
    assert (await store.list_items(q="深层索引"))[0].id == iid


async def test_v7_rebuilds_full_text_and_preserves_existing_items():
    await init_db()
    src = await store.create_source("Old", "rss", "https://example.org")
    iid = await store.insert_item_from_raw(src, raw("old"))
    async with write_transaction() as tx:
        await tx.execute("DROP TABLE items_fts")
        await tx.execute(
            "CREATE VIRTUAL TABLE items_fts USING fts5(title_en,title_zh,summary_en,summary_zh,key_points_zh,tags_zh)"
        )
    await store.set_meta("schema_version", "7")
    await close_db()
    await init_db()
    assert [item.id for item in await store.list_items(q="深层索引")] == [iid]
    assert (await Processor().status()).distill.queued == 0


async def test_embedding_resumes_without_repeating_distillation(monkeypatch):
    from prism_sidecar import embeddings
    from prism_sidecar.db import vec_available

    await init_db()
    if not vec_available():
        pytest.skip("sqlite-vec unavailable")
    src = await store.create_source("S", "rss", "https://example.org")
    iid = await store.insert_item_from_raw(src, raw("one"), enqueue=True)
    model = SimpleNamespace(distill=AsyncMock(return_value=DistilledItem("ready", "summary")))
    monkeypatch.setattr(sync, "get_configured_distiller", lambda: model)
    worker = Processor()
    await worker.start()
    try:
        await wait_count(worker, "done", 1)
        assert (await worker.status()).embed.queued == 1
    finally:
        await worker.stop()
    await close_db()
    await init_db()
    monkeypatch.setattr(embeddings, "embeddings_available", lambda: True)
    embed = AsyncMock(return_value=[[0.0] * embeddings.EMBED_DIM])
    monkeypatch.setattr(embeddings, "embed_texts", embed)
    worker = Processor()
    await worker.start()
    try:
        async with asyncio.timeout(5):
            while not (await worker.status()).embed.done:
                await asyncio.sleep(0.02)
        assert (await store.get_item(iid)).title_zh == "ready"
        assert await store.count_vectors() == 1
        model.distill.assert_awaited_once()
        embed.assert_awaited_once()
    finally:
        await worker.stop()


async def test_privacy_pause_retains_queued_work_without_charging(monkeypatch):
    from prism_sidecar import privacy

    await init_db()
    src = await store.create_source("S", "rss", "https://example.org")
    await store.insert_item_from_raw(src, raw("pending"), enqueue=True)
    monkeypatch.setattr(sync, "get_configured_distiller", lambda: object())
    worker = Processor()
    settings = privacy.Choices(distillation=False, vectors=True, answers=True, webhooks=True)
    await privacy.save(settings)
    assert await worker._claim("distill") is None
    assert (await worker.status()).distill.queued == 1
    assert (await worker.status()).used == 0
    await privacy.save(settings.model_copy(update={"distillation": True}))
    assert await worker._claim("distill") is not None


@pytest.mark.parametrize("queued", [False, True])
async def test_headline_only_rss_skips_model_and_notifies_once(monkeypatch, queued):
    import respx
    from httpx import Response

    from prism_sidecar import webhooks
    from prism_sidecar.pipeline.distill import count_pending_distill_items, list_pending_distill_ids

    await init_db()
    source = await store.create_source("News", "rss", "https://example.org/feed")
    send = AsyncMock()
    monkeypatch.setattr(webhooks, "dispatch_for_items", send)
    model = SimpleNamespace(distill=AsyncMock(return_value=DistilledItem("真实内容", "摘要")))
    feed = """<rss version="2.0"><channel>
        <item><title>Release only</title><link>https://example.org/a</link></item>
        <item><title>Short fix</title><description>Fixed an import error in the parser.</description>
        <link>https://example.org/b</link></item></channel></rss>"""
    with respx.mock() as mock:
        mock.get(source.url).mock(return_value=Response(200, text=feed))
        outcome = await sync.fetch_source_data(source)
    stats = await sync.process_fetched_source(source, outcome, None if queued else model, enqueue=queued)
    assert stats.new_items == 2 and not stats.error
    rows = {item.title_en: item for item in await store.list_items()}
    skipped = rows["Release only"]
    short = rows["Short fix"]
    assert skipped.review.skipped and skipped.review.reason == "headline"
    assert not short.review.skipped and short.review.thin
    assert not skipped.distilled_at and not skipped.summary_zh
    assert "_prismReview" not in skipped.metadata_json
    assert model.distill.await_count == int(not queued)
    assert await count_pending_distill_items() == int(queued)
    assert await list_pending_distill_ids() == ([short.id] if queued else [])
    again = await sync.process_fetched_source(source, outcome, None, enqueue=queued)
    assert again.new_items == 0
    send.assert_awaited_once()
    assert set(send.await_args.args[0]) == ({skipped.id} if queued else {short.id, skipped.id})
    worker = Processor()
    assert (await worker.status()).distill.queued == int(queued)
    assert (await worker.status()).used == 0
    count, _ = await worker.enqueue_missing("distill", 20)
    assert count == 0
    await worker.stop()


async def test_evidence_only_on_detail_and_no_backfill():
    from prism_sidecar.app import get_item

    await init_db()
    source = await store.create_source("Notes", "rss", "https://example.org/notes")
    article = raw("Release notes")
    passage = "The root cause was a missing lock when two workers shared the same connection."
    article.content = passage + " Additional observations followed. " * 5
    article.metadata = {"feed_kind": "rss", "_prismReview": {"skipped": True}}
    iid = await store.insert_item_from_raw(source, article)
    listed = await store.get_item(iid)
    assert listed.review.excerpt is None and not listed.review.skipped
    assert listed.metadata_json == {"feed_kind": "rss"}
    assert (await get_item(iid)).review.excerpt == passage
    async with write_transaction() as tx:
        await tx.execute("UPDATE items SET metadata_json='{}' WHERE id=?", (iid,))
    assert (await get_item(iid)).review.excerpt == passage
    assert (await store.get_item(iid)).review is None


async def test_upgrade_v10_keeps_items_and_creates_empty_units():
    from prism_sidecar import units

    await init_db()
    source = await store.create_source("Old", "rss", "https://example.org/feed")
    iid = await store.insert_item_from_raw(source, raw("preserved"))
    async with write_transaction() as tx:
        await tx.execute("DROP TABLE knowledge_units")
        await tx.execute("UPDATE _meta SET value='10' WHERE key='schema_version'")
    await close_db()
    await init_db()
    assert (await store.get_item(iid)).title_en == "preserved"
    assert await units.listing("", None, None, None, 10, 0) == []
    assert (await store.list_items(q="深层索引测试"))[0].id == iid
