"""Fixed Chinese/English evidence sets. Real FTS5, SQLite and vec0, no provider traffic."""

from __future__ import annotations

import json
import sys
from datetime import date, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient
from pydantic import ValidationError

from prism_sidecar import backups, embeddings, events, mcp_server, qa, store
from prism_sidecar.app import app
from prism_sidecar.db import init_db, vec_available
from prism_sidecar.distillers.base import DistilledItem
from prism_sidecar.fetchers.base import RawItem
from prism_sidecar.models import ContentType
from prism_sidecar.pipeline.processing import Control, Processor

pytestmark = pytest.mark.asyncio
DAY = date(2026, 12, 10)
EN = "Orion supports 32 languages."
ZH = "星河模型支持24种语言。"


async def add(name: str, body: str, day: date = DAY) -> str:
    src = await store.create_source(name, "rss", f"https://feed.example/{name}")
    published = datetime.combine(day, datetime.min.time()).replace(hour=12).astimezone()
    return await store.insert_item_from_raw(
        src,
        RawItem(
            url=f"https://example.org/{name}",
            title=name,
            content=body,
            published_at=published,
            content_type=ContentType.article,
        ),
    )


def completion(monkeypatch, claims: list, disagreements: list):
    monkeypatch.setenv("DEEPSEEK_API_KEY", "test-only")
    content = json.dumps({"claims": claims, "disagreements": disagreements}, ensure_ascii=False)
    call = AsyncMock(return_value={"choices": [{"message": {"content": content}}]})
    monkeypatch.setitem(sys.modules, "litellm", SimpleNamespace(acompletion=call))
    return call


@pytest.mark.parametrize(
    "question,body,lang", [("How many languages does Orion support?", EN, "en"), ("星河模型支持多少种语言？", ZH, "zh")]
)
async def test_supported_answer_and_verbatim_export(monkeypatch, question, body, lang):
    await init_db()
    iid = await add("original", "prefix " * 400 + body)
    statement = {"text": body, "itemId": iid, "quote": body}
    model = completion(monkeypatch, [statement], [])
    result = await qa.ask(qa.Question(question=question, language=lang))
    assert result.status == "answered" and not result.semantic_used
    assert result.claims[0].quote == body and result.claims[0].item_id == iid
    assert body in result.evidence[0].excerpt and result.evidence[0].excerpt in await store.get_item_content(iid)
    exported = Path(await qa.export(result)).read_text()
    assert body in exported and "[^1]" in exported and "https://example.org/original" in exported
    model.assert_awaited_once()
    result.evidence[0].url = "https://incorrect.example"
    with pytest.raises(ValueError):
        await qa.export(result)


@pytest.mark.parametrize("question", ["Which shuttle visited Neptune?", "火星移民计划怎样推进？", "?!..."])
async def test_no_evidence_skips_generation(monkeypatch, question):
    await init_db()
    await add("only", EN)
    call = completion(monkeypatch, [], [])
    answer = await qa.ask(qa.Question(question=question))
    assert answer.status == "insufficient" and not answer.evidence
    call.assert_not_called()


async def test_no_model_and_conflicting_accounts(monkeypatch):
    await init_db()
    a = await add("site-a", EN)
    b = await add("site-b", "Orion supports 24 languages.")
    req = qa.Question(question="Orion languages", language="en")
    local = await qa.ask(req)
    assert local.status == "evidence" and local.reason == "noModel" and len(local.evidence) == 2
    positions = [{"text": e.excerpt, "quote": e.excerpt, "itemId": e.item_id} for e in local.evidence]
    completion(monkeypatch, [], positions)
    result = await qa.ask(req)
    assert result.status == "conflict" and {c.item_id for c in result.disagreements} == {a, b}
    assert not result.claims and "Disagreements" in qa.markdown(result)
    completion(monkeypatch, [], [positions[0], positions[0]])
    assert (await qa.ask(req)).reason == "unverified"
    completion(monkeypatch, [], [])
    assert (await qa.ask(req)).reason == "abstained"


async def test_scoped_retrieval_excludes_out_of_bounds_and_rejects_model_fabrication(monkeypatch):
    await init_db()
    inside = await add("inside", EN)
    await store.add_item_tag(inside, "models")
    outside = await add("outside", "Orion supports 72 languages.", DAY + timedelta(days=1))
    await store.add_item_tag(outside, "models")
    await add("untagged", EN)
    req = qa.Question(question="Orion", tag="models", from_day=DAY, to_day=DAY)
    for iid, quote, text in [
        (outside, EN, EN),
        (inside, "fake quote", EN),
        (inside, EN, "Orion supports 500 languages."),
    ]:
        model = completion(monkeypatch, [{"itemId": iid, "quote": quote, "text": text}], [])
        result = await qa.ask(req)
        assert [e.item_id for e in result.evidence] == [inside]
        assert result.reason == "unverified" and not result.claims
        prompt = model.await_args.kwargs["messages"][1]["content"]
        assert "72 languages" not in prompt and outside not in prompt
    assert not (await qa.retrieve(req.model_copy(update={"source_id": "nonexistent"}))).evidence
    with pytest.raises(ValidationError):
        qa.Question(question="Orion", from_day=DAY, to_day=DAY - timedelta(days=1))


async def test_hybrid_filters_fallback_and_mcp_no_remote(monkeypatch):
    await init_db()
    if not vec_available():
        pytest.skip("sqlite-vec unavailable")
    ids = [
        await add("literal", "Orion is multilingual."),
        await add("synonym", "A polyglot assistant."),
        await add("other", "Excluded"),
        await add("old", "Excluded", DAY - timedelta(days=1)),
    ]
    vec = [1.0] + [0.0] * (embeddings.EMBED_DIM - 1)
    for iid in ids:
        await store.upsert_item_vector(iid, vec)
        if iid != ids[2]:
            await store.update_item_distilled(iid, DistilledItem("助手", "简介", tags_zh=["AI"]))
    monkeypatch.setattr(embeddings, "embeddings_available", lambda: True)
    embed = AsyncMock(return_value=vec)
    monkeypatch.setattr(embeddings, "embed_query", embed)
    req = qa.Question(question="Orion", from_day=DAY, tag="AI", generate=False)
    result = await qa.ask(req)
    assert result.semantic_used
    assert [(e.item_id, e.match) for e in result.evidence] == [(ids[0], "both"), (ids[1], "semantic")]
    agent = await mcp_server.prism_evidence("Orion", from_day=str(DAY), tag="AI", query_vector=vec)
    assert agent["evidence"] == result.model_dump(mode="json", by_alias=True)["evidence"]
    embed.assert_awaited_once()
    event = result.evidence[1].event_id
    assert [e.item_id for e in (await qa.ask(req.model_copy(update={"event_id": event}))).evidence] == [ids[1]]
    embed.side_effect = embeddings.EmbeddingError("offline")
    fallback = await qa.ask(req)
    assert not fallback.semantic_used and [e.item_id for e in fallback.evidence] == [ids[0]]


async def test_saved_question_alert_timeline_backup_and_http_mcp_parity():
    async with LifespanManager(app), AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8765") as client:
        iid = await add("original", ZH)
        event = (await events.feed()).events[0].event_id
        body = {"question": "星河模型", "generate": False, "semantic": False, "limit": 1}
        first = (await client.post("/api/qa", json={**body, "eventId": event})).json()
        agent = await mcp_server.prism_evidence("星河模型", event_id=event, limit=1)
        assert first["evidence"] == agent["evidence"] and first["evidence"][0]["itemId"] == iid
        assert (await client.post("/api/qa", json={**body, "soruceId": "bad"})).status_code == 422
        export = await client.post("/api/qa/export", json=first)
        assert Path(export.json()["path"]).is_file()
        key = (await client.post("/api/questions", json=body)).json()["id"]
        assert (await client.post("/api/questions", json=body)).json()["id"] == key
        assert (await client.get("/api/questions")).json()[0]["newCount"] == 0
        recent = await add("latest", ZH, DAY + timedelta(days=1))
        assert (await client.get("/api/questions")).json()[0]["newCount"] == 1
        history = (await client.post("/api/qa/timeline", json=body)).json()
        assert history["hasMore"] and history["evidence"][0]["itemId"] == recent
        older = (await client.post("/api/qa/timeline?offset=1", json=body)).json()
        assert not older["hasMore"] and older["evidence"][0]["itemId"] == iid
        assert (await client.post(f"/api/questions/{key}/ask")).status_code == 200
        assert (await client.get("/api/questions")).json()[0]["newCount"] == 0
        info = await backups.create()
        await client.delete(f"/api/questions/{key}")
        assert not await qa.saved()
        await backups.restore(Path(info.path).read_bytes(), info.checksum)
        assert (await qa.saved())[0].id == key


async def test_budget_exhausted_keeps_evidence(monkeypatch):
    await init_db()
    await add("original", EN)
    await Processor().control(Control(action="limit", daily_limit=1))
    model = completion(monkeypatch, [], [])
    req = qa.Question(question="Orion")
    await qa.ask(req)
    result = await qa.ask(req)
    assert result.reason == "limit" and result.evidence[0].excerpt == EN
    model.assert_awaited_once()


async def test_reject_polarity_reversal_and_show_local_markdown(monkeypatch):
    await init_db()
    iid = await add("negative", "Atlas does not support streaming.")
    completion(
        monkeypatch,
        [{"itemId": iid, "text": "Atlas supports streaming.", "quote": "Atlas does not support streaming."}],
        [],
    )
    result = await qa.ask(qa.Question(question="Atlas"))
    assert result.reason == "unverified" and not result.claims
    text = qa.markdown(result)
    assert "[^1]:" not in text and "https://example.org/negative" in text


async def test_malformed_provider_and_outage_fall_back_to_local_evidence(monkeypatch):
    await init_db()
    await add("report", ZH)
    model = completion(monkeypatch, [], [])
    model.return_value = {"choices": [{"message": {"content": "not json"}}]}
    req = qa.Question(question="星河模型")
    assert (await qa.ask(req)).reason == "unverified"
    model.side_effect = TimeoutError
    answer = await qa.ask(req)
    assert answer.reason == "unavailable" and answer.evidence[0].excerpt == ZH


async def test_v2_archive_and_v9_upgrade_preserve_scoped_evidence():
    from prism_sidecar.db import close_db
    from prism_sidecar.store._tx import write_transaction

    await init_db()
    iid = await add("preserved", EN)
    src = (await store.get_item(iid)).source_id
    info = await backups.create()
    old = backups.verify(Path(info.path).read_bytes())
    old.tables.pop("agent_history")
    old.tables.pop("agent_proposals")
    old.tables.pop("agent_records")
    old.tables.pop("agent_projects")
    old.version = 2
    old.tables.pop("note_revisions")
    old.tables.pop("unit_history")
    old.tables.pop("unit_links")
    old.tables.pop("knowledge_units")
    old.tables.pop("saved_questions")
    old.sha256 = backups._digest(old)
    await backups.restore(json.dumps(old.model_dump()).encode(), old.sha256)
    async with write_transaction() as tx:
        await tx.execute("DROP TABLE saved_questions")
    await store.set_meta("schema_version", "9")
    await close_db()
    await init_db()
    question = qa.Question(question="Orion", source_id=src)
    assert (await qa.retrieve(question)).evidence[0].item_id == iid
    await qa.save(question)
    await add("excluded", EN)
    assert (await qa.saved())[0].new_count == 0


async def test_chinese_conflict_isolated_from_old_and_unrelated_reports(monkeypatch):
    await init_db()
    sources = [
        ("primary", "星河模型支持24种语言。", DAY),
        ("second", "星河模型支持32种语言。", DAY),
        ("stale", "星河模型支持10种语言。", DAY - timedelta(days=1)),
    ]
    claims = []
    for name, text, day in sources:
        iid = await add(name, text, day)
        if day == DAY:
            claims.append({"itemId": iid, "quote": text, "text": text})
    model = completion(monkeypatch, [], claims)
    req = qa.Question(question="星河模型支持多少种语言？", from_day=DAY, to_day=DAY)
    answer = await qa.ask(req)
    assert answer.status == "conflict"
    assert {e.source_name for e in answer.evidence} == {"primary", "second"}
    assert "支持10种语言" not in model.await_args.kwargs["messages"][1]["content"]
    for claim in answer.disagreements:
        item = await store.get_item(claim.item_id)
        assert claim.quote in await store.get_item_content(item.id)
        assert next(e.url for e in answer.evidence if e.item_id == item.id) == item.url
    assert "来源分歧" in qa.markdown(answer)


async def test_saved_question_and_corrupt_backup_do_not_replace_user_data():
    await init_db()
    await add("primary", EN)
    key = await qa.save(qa.Question(question="Orion"))
    archive = await backups.create()
    invalid = backups.verify(Path(archive.path).read_bytes())
    invalid.tables["saved_questions"][0][1] = '{"question":"Orion","unknownFilter":"unexpected"}'
    invalid.sha256 = backups._digest(invalid)
    with pytest.raises(ValueError):
        await backups.restore(json.dumps(invalid.model_dump()).encode(), invalid.sha256)
    assert (await qa.saved())[0].id == key
    assert len(await store.list_items()) == 1


async def test_versioned_unit_parity_scope_and_export(monkeypatch):
    from prism_sidecar import units

    async with LifespanManager(app), AsyncClient(transport=ASGITransport(app=app), base_url="http://127.0.0.1:8765") as client:
        first = await add("source-a", "正文中的第一段。")
        second = await add("source-b", "另一个独立来源。")
        query = "如何排查导入失败？"
        draft = units.Draft(itemId=first, title="导入失败", claim="我认为应先检查编码", kind="method",
                            problem=query, practice="复制一行进行测试", state="confirmed", quote="正文中的第一段。")
        note = await units.save(draft)
        peer = await units.save(draft.model_copy(update={
            "item_id": second, "quote": "另一个独立来源。", "state": "candidate", "claim": "可能是网络问题",
        }))
        model = completion(monkeypatch, [], [])
        embed = AsyncMock()
        monkeypatch.setattr(embeddings, "embed_query", embed)
        body = {"question": query, "language": "zh"}
        result = (await client.post("/api/qa", json=body)).json()
        agent = await mcp_server.prism_evidence(query)
        assert result["unitEvidence"] == agent["unitEvidence"]
        best, other = result["unitEvidence"]
        assert best["id"] == note.id and best["revision"] == 1 and best["quote"] == draft.quote
        assert best["usable"] and best["exactProblem"] and best["nature"] == "opinion"
        assert other["id"] == peer.id and not other["usable"] and other["nature"] == "inference"
        assert result["reason"] == "confirmedUnits"
        for params in [{"tag": "unknown"}, {"from_day": str(DAY + timedelta(days=1))}, {"event_id": "bad"}]:
            assert not (await mcp_server.prism_evidence(query, **params))["unitEvidence"]
        single = await mcp_server.prism_evidence(query, source_id=peer.source_id)
        assert single["status"] == "insufficient" and single["unitEvidence"] == [other]
        exported = await client.post("/api/qa/export", json=result)
        assert exported.status_code == 200, exported.text
        text = Path(exported.json()["path"]).read_text()
        assert note.id in text and "v1" in text and "观点" in text and draft.quote in text
        altered = json.loads(json.dumps(result))
        altered["unitEvidence"][0]["claim"] = "modified"
        assert (await client.post("/api/qa/export", json=altered)).status_code == 409
        link = await units.connect(note.id, units.LinkRequest(
            peer=peer.id, relation="conflict", baseRevision=1, peerRevision=1))
        assert (await client.post("/api/qa/export", json=result)).status_code == 409
        scoped = await mcp_server.prism_evidence(query, source_id=note.source_id)
        assert scoped["status"] == "conflict" and len(scoped["unitEvidence"]) == 1
        assert not scoped["unitEvidence"][0]["usable"] and peer.id not in str(scoped)
        await units.disconnect(note.id, link.id)
        await units.save(units.Edit(**draft.model_dump(), revision=1), note.id)
        assert (await client.post("/api/qa/export", json=result)).status_code == 409
        assert (await mcp_server.prism_evidence("复制一行"))["unitEvidence"][0]["revision"] == 2
        model.assert_not_awaited()
        embed.assert_not_awaited()


async def test_replacements_stale_duplicates_and_weak_article(monkeypatch):
    from prism_sidecar import units

    await init_db()
    model = completion(monkeypatch, [], [])
    await add("Headline", "Headline")
    weak = await qa.ask(qa.Question(question="Headline"))
    assert weak.reason == "weakSource" and weak.status == "insufficient"
    req = qa.Question(question="Retry policy")
    a = await add("first", "Use a delay of 3 seconds.")
    b = await add("second", "Use a delay of 5 seconds.")
    draft = units.Draft(itemId=a, quote="Use a delay of 3 seconds.", title="Delay", kind="method",
                        problem=req.question, claim="Wait 3 seconds", state="confirmed")
    old = await units.save(draft)
    newer = await units.save(draft.model_copy(update={
        "item_id": b, "quote": "Use a delay of 5 seconds.", "claim": "Wait 5 seconds",
    }))
    assert (await qa.ask(req)).status == "conflict"
    link = await units.connect(old.id, units.LinkRequest(
        peer=newer.id, relation="replace", baseRevision=1, peerRevision=1))
    result = await qa.ask(req)
    assert [(u.id, u.usable) for u in result.unit_evidence] == [(newer.id, True), (old.id, False)]
    assert result.unit_evidence[1].outdated
    await units.disconnect(old.id, link.id)
    await units.connect(old.id, units.LinkRequest(
        peer=newer.id, relation="duplicate", baseRevision=1, peerRevision=1))
    assert [u.id for u in (await qa.ask(req)).unit_evidence] == [old.id]
    await units.save(units.Edit(**draft.model_dump(), revision=1), old.id)
    assert all(u.needs_review and not u.usable for u in (await qa.ask(req)).unit_evidence)
    model.assert_not_awaited()
