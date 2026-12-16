"""Fixed local-day releases, corrections, idempotence and MCP parity."""

from __future__ import annotations

import json
from datetime import date, datetime, timedelta
from pathlib import Path

import pytest
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient

from prism_sidecar import backups, events, mcp_server, store
from prism_sidecar.app import app
from prism_sidecar.db import close_db, get_read_db, init_db
from prism_sidecar.distillers.base import DistilledItem
from prism_sidecar.events import Edit, Follow
from prism_sidecar.fetchers.base import RawItem
from prism_sidecar.models import ContentType

pytestmark = pytest.mark.asyncio
DAY = date(2026, 12, 10)
NEXT = DAY + timedelta(days=1)


async def add(title: str, key: str, day: date = DAY) -> str:
    source = await store.create_source(key, "rss", f"https://example.org/{key}")
    when = datetime.combine(day, datetime.min.time()).replace(hour=12).astimezone()
    return await store.insert_item_from_raw(
        source, RawItem(f"https://example.org/{key}/news", title, "text", when, ContentType.article)
    )


async def release() -> list[str]:
    return [
        await add("Acme launches Orion 2.0", "A"),
        await add("Introducing Orion 2.0 from Acme", "B"),
        await add("Acme 正式发布 Orion 2.0", "C"),
    ]


async def test_daily_reports_updates_no_news_and_mcp_parity():
    async with LifespanManager(app), AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8765") as client:
        ids = await release()
        other = await add("Acme launches Orion 2.1", "D")
        followup = await add("Orion 2.0: Acme benchmark results", "E", NEXT)
        path = f"/api/briefs/{DAY}"
        daily = (await client.post(path)).json()
        assert daily == (await client.post(path)).json() == (await client.get(path)).json()
        assert daily == await mcp_server.prism_daily_brief(str(DAY))
        assert daily["total"] == 2
        launch = next(e for e in daily["events"] if len(e["articles"]) == 3)
        assert launch["kind"] == "new"
        assert {a["itemId"] for a in launch["articles"]} == set(ids)
        assert all(a["summaryZh"] is None and a["publishedAt"] and a["url"] for a in launch["articles"])
        assert other not in ids
        await store.update_item_distilled(followup, DistilledItem("实测", "后续测试结果"))
        update = (await client.get(f"/api/briefs/{NEXT}")).json()
        assert update == await mcp_server.prism_daily_brief(str(NEXT))
        (event,) = update["events"]
        assert event["kind"] == "update" and event["eventId"] == launch["eventId"]
        (article,) = event["articles"]
        assert event["changes"] == [{"text": article["summaryZh"], "itemIds": [followup]}]
        assert article["itemId"] == followup and article["summaryZh"] == "后续测试结果"
        timeline = (await client.get("/api/events", params={"eventId": event["eventId"]})).json()
        assert timeline == await mcp_server.prism_list_events(event_id=event["eventId"])
        assert len(timeline["events"][0]["articles"]) == 4
        empty = f"/api/briefs/{NEXT + timedelta(days=1)}"
        assert (await client.post(empty)).json()["events"] == []
        assert (await client.post(empty)).json()["total"] == 0
        assert len((await client.get("/api/briefs")).json()) == 3


async def test_manual_corrections_and_archive_survive_restart_and_restore():
    await init_db()
    ids = await release()
    original = (await events.feed()).events[0].event_id
    with pytest.raises(ValueError):
        await events.edit(Edit(action="split", event_id=original, item_ids=ids))
    separate = await events.edit(Edit(action="split", event_id=original, item_ids=[ids[1]]))
    unrelated = await add("A separate analysis", "D")
    source = (await events.feed(q="separate analysis")).events[0].event_id
    await events.edit(Edit(action="merge", event_id=source, target_id=separate))
    await close_db()
    await init_db()
    await add("Acme launches Orion 2.0", "E", NEXT)
    alias = await events.feed(event_id=source)
    assert alias.events[0].event_id == separate
    assert {ids[1], unrelated} <= {a.item_id for a in alias.events[0].articles}
    assert ids[0] not in {a.item_id for a in alias.events[0].articles}
    await events.follow(Follow(topic="SEPARATE", following=True))
    assert (await events.feed()).events[0].event_id == separate
    await events.edit(Edit(action="mute", event_id=original))
    assert (await events.feed()).total == 1
    before = await events.feed(day=DAY, include_muted=True)
    await events.generate(NEXT + timedelta(days=1))
    archive = await backups.create()
    blob = Path(archive.path).read_bytes()
    await events.edit(Edit(action="unmute", event_id=original))
    await backups.restore(blob, archive.checksum)
    assert (await events.feed(day=DAY, include_muted=True)) == before
    assert (await events.feed()).total == 1
    assert len(await events.editions()) == 3
    assert len(await get_read_db().execute_fetchall("SELECT * FROM event_edits")) == 2


async def test_legacy_v1_backup_and_v8_backfill():
    await init_db()
    await release()
    saved = await backups.create()
    legacy = backups.verify(Path(saved.path).read_bytes())
    legacy.version = 1
    legacy.tables = {k: v for k, v in legacy.tables.items() if k in backups.V1_COLUMNS}
    legacy.sha256 = backups._digest(legacy)
    await backups.restore(json.dumps(legacy.model_dump()).encode(), legacy.sha256)
    assert len((await events.feed()).events[0].articles) == 3
    from prism_sidecar.store._tx import write_transaction

    async with write_transaction() as tx:
        await tx.execute("DELETE FROM event_items")
        await tx.execute("DELETE FROM events")
        await tx.execute("DELETE FROM daily_briefs")
    await store.set_meta("schema_version", "8")
    await close_db()
    await init_db()
    assert (await events.feed(day=DAY)).total == 1


async def test_version_variant_and_time_window():
    await init_db()
    await add("Orion 3 Pro released", "first")
    await add("Orion 3 Mini released", "second")
    await add("Orion 3 Mini released", "third", DAY + timedelta(days=10))
    assert (await events.feed()).total == 3


async def test_same_vendor_different_product_and_previous_summary_not_repeated():
    await init_db()
    first = await add("Acme Atlas 2.0 launch", "site-one")
    await add("Acme Orion 2.0 launch", "site-two")
    assert (await events.feed(day=DAY)).total == 2
    second = await add("Acme Atlas 2 benchmark", "site-three", NEXT)
    for iid in (first, second):
        await store.update_item_distilled(iid, DistilledItem("报告", "相同结论"))
    (entry,) = (await events.feed(day=NEXT)).events
    assert entry.kind == "update" and not entry.changes
    assert entry.articles[0].item_id == second


async def test_local_midnight_and_topic_sorting_and_muted_counts():
    await init_db()
    src = await store.create_source("Feed", "rss", "https://feed.example")
    midnight = datetime.combine(NEXT, datetime.min.time()).astimezone()
    for n, title in enumerate(["Acme Orion 4 launch", "Other team updates"]):
        raw = RawItem(f"https://feed.example/{n}", title, "body", midnight + timedelta(seconds=n), ContentType.article)
        await store.insert_item_from_raw(src, raw)
    assert not (await events.feed(day=DAY)).events
    await events.follow(Follow(topic="Orion", following=True))
    popular = await events.feed(day=NEXT, limit=1)
    assert popular.total == 2 and popular.events[0].topics == ["orion"]
    assert (await events.feed(day=NEXT, interest=False)).events[0].topics == []
    assert (await events.feed(day=NEXT, offset=1)).events[0].topics == []
    await events.edit(Edit(action="mute", event_id=popular.events[0].event_id))
    assert (await events.editions())[0].count == 1
    assert (await events.feed(day=NEXT, q="Orion")).total == 0
    assert (await events.feed(day=NEXT, q="Orion", include_muted=True)).total == 1
    await events.follow(Follow(topic="Orion", following=False))
    assert not (await events.feed()).topics


async def test_edits_and_day_survive_bad_v2_reference():
    await init_db()
    await release()
    before = await events.feed(day=DAY)
    info = await backups.create()
    archive = backups.verify(Path(info.path).read_bytes())
    archive.tables["event_items"][0][1] = "not-an-event"
    archive.sha256 = backups._digest(archive)
    with pytest.raises(ValueError, match="invalid event membership"):
        await backups.restore(json.dumps(archive.model_dump()).encode(), archive.sha256)
    assert await events.feed(day=DAY) == before
