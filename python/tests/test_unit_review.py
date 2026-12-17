from datetime import datetime, timezone
from pathlib import Path

import pytest
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient

from prism_sidecar import backups, store, units
from prism_sidecar.app import app
from prism_sidecar.db import close_db, init_db
from prism_sidecar.fetchers.base import RawItem
from prism_sidecar.store._tx import write_transaction

pytestmark = pytest.mark.asyncio


async def add(name: str, quote: str, claim: str = "允许重试", **fields) -> dict:
    source = await store.create_source(name, "rss", f"https://example.org/{name}")
    iid = await store.insert_item_from_raw(
        source, RawItem(f"https://example.org/{name}/1", name, quote, datetime.now(timezone.utc))
    )
    return dict(itemId=iid, title=name, claim=claim, kind="method", quote=quote, problem="超时怎么办", **fields)


async def test_relationships_versions_and_restore():
    async with LifespanManager(app), AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8765") as c:
        drafts = [await add("base", "原文一"), await add("reprint", "原文一"), await add("other", "原文二"),
                  await add("opposite", "原文三", "不允许重试"), await add("limited", "原文四", conditions="本地")]
        saved = [(await c.post("/api/units", json=d)).json() for d in drafts]
        path = "/api/units/" + saved[0]["id"]

        async def link(index, relation, status=201, revision=1):
            response = await c.post(path + "/links", json={
                "peer": saved[index]["id"], "baseRevision": revision,
                "peerRevision": 1, "relation": relation,
            })
            assert response.status_code == status, response.text
            return response.json()

        async def review(rev=1):
            response = await c.get(path + f"/review?revision={rev}")
            assert response.status_code == 200, response.text
            return response.json()

        assert {x["unit"]["title"]: x["suggestion"] for x in (await review())["comparisons"]} == {
            "reprint": "duplicate", "other": "support", "opposite": "conflict", "limited": "conditions",
        }
        filtered = (await c.get("/api/units", params={"q": "base", "limit": 1})).json()
        assert len(filtered) == 1 and filtered[0]["possibleConflict"]
        await link(0, "support", 409)
        copied = await link(1, "support")
        assert (await review())["supportingSources"] == 1
        await link(2, "support")
        assert (await review())["supportingSources"] == 2
        await link(2, "supplement", 409)
        assert (await c.delete(path + "/links/" + copied["id"])).status_code == 200
        folded = await link(1, "duplicate")
        assert len((await c.get("/api/units")).json()) == 4
        assert (await c.get("/api/units/problems")).json()[0]["candidates"] == 4
        assert (await c.delete(path + "/links/" + folded["id"])).status_code == 200
        assert len((await c.get("/api/units")).json()) == 5
        await link(3, "conflict")
        await link(4, "replace")
        base = (await c.get("/api/units", params={"item_id": drafts[0]["itemId"]})).json()[0]
        assert not base["possibleConflict"]
        assert base["outdated"] and base["disputed"] and base["links"] == 3
        edited = (await c.put(path, json={**drafts[0], "revision": 1, "claim": "只允许重试一次"})).json()
        assert edited["needsReview"] and not edited["outdated"] and not edited["disputed"]
        assert edited["revision"] == 2 and edited["historyCount"] == 1
        await link(1, "support", 409)
        assert (await c.post(path + "/restore/1?revision=1")).status_code == 409
        reverted = (await c.post(path + "/restore/1?revision=2")).json()
        assert reverted["revision"] == 3 and reverted["claim"] == drafts[0]["claim"]
        history = (await review(3))["history"]
        assert [x["claim"] for x in history] == ["只允许重试一次", "允许重试"]
        snapshot = await backups.create()
        blob = Path(snapshot.path).read_bytes()
        bad = backups.verify(blob)
        bad.tables["unit_links"][0][3] = 99
        bad.sha256 = backups._digest(bad)
        with pytest.raises(ValueError):
            await backups.restore(bad.model_dump_json().encode(), bad.sha256)
        assert (await c.delete(path + "?revision=3")).status_code == 200
        await backups.restore(blob, snapshot.checksum)
        assert (await review(3))["history"] == history
        assert sum(comp["stale"] for comp in (await review(3))["comparisons"]) == 3


async def test_v11_and_v4_upgrade_with_existing_revision():
    await init_db()
    draft = await add("old", "原文")
    unit = await units.save(units.Draft(**draft))
    async with write_transaction() as tx:
        await tx.execute("DROP VIEW live_links")
        await tx.execute("DROP TABLE unit_history")
        await tx.execute("DROP TABLE unit_links")
        await tx.execute("UPDATE knowledge_units SET revision=7")
        await tx.execute("UPDATE _meta SET value='11' WHERE key='schema_version'")
    await close_db()
    await init_db()
    snapshot = await backups.create()
    old = backups.verify(Path(snapshot.path).read_bytes())
    old.version = 4
    old.tables = {k: v for k, v in old.tables.items() if k in backups.V4_COLUMNS}
    old.sha256 = backups._digest(old)
    await backups.restore(old.model_dump_json().encode(), old.sha256)
    assert not (await units.review(unit.id, 7)).history
    await units.save(units.Edit(**draft, revision=7), unit.id)
    assert (await units.review(unit.id, 8)).history[0].revision == 7


async def test_reject_cycles_and_chained_folds_and_unrelated_claims():
    from fastapi import HTTPException

    await init_db()
    one, two, three = [await units.save(units.Draft(**await add(name, name))) for name in ("a", "b", "c")]
    different = await add("other", "Text")
    different["problem"] = "不同问题"
    other = await units.save(units.Draft(**different))

    async def link(a, b, relation):
        return await units.connect(a.id, units.LinkRequest(
            peer=b.id, baseRevision=1, peerRevision=1, relation=relation
        ))

    await link(one, two, "replace")
    await link(two, three, "replace")
    for a, b, relation in [(three, one, "replace"), (one, three, "duplicate"), (one, other, "supplement")]:
        with pytest.raises(HTTPException) as err:
            await link(a, b, relation)
        assert err.value.status_code == 409
    assert len((await units.review(one.id, 1)).comparisons) == 2
