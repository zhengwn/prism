"""Concurrency behaviour of the v0.5.x two-stage sync pipeline.

Targets `orchestrator._run_pipeline_for_sources` directly (real tmp-dir
DB from conftest, fake fetchers/distillers) and pins down the contract
introduced by the fetch-parallelisation:

* fetches for different sources OVERLAP (up to SYNC_FETCH_CONCURRENCY);
* the DB-write + distill stage never runs two sources at once, and
  consumes results in the original source order;
* PRISM_SYNC_FETCH_CONCURRENCY=1 restores the old fully-serial fetch;
* cancel mid-run still lands status=cancelled on a per-source boundary.

It also covers the mutual exclusion between a sync job and a redistill
batch — both drive the same progress_store and the same provider quota,
so running them at once corrupts the progress framing.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone

import pytest
from fastapi import HTTPException

from prism_sidecar import store
from prism_sidecar.db import init_db
from prism_sidecar.distillers.base import DistilledItem, DistillerKeyInvalid
from prism_sidecar.fetchers import registry
from prism_sidecar.fetchers.base import RawItem
from prism_sidecar.models import ContentType, SyncJobStatus
from prism_sidecar.pipeline import orchestrator
from prism_sidecar.pipeline import sync as sync_mod
from prism_sidecar.pipeline.processing import Processor


@pytest.fixture(autouse=True)
def _clean_orchestrator_state():
    """The orchestrator's job registries are module-level globals that
    outlive a test. Reset them so a leaked job id from one test can't
    make the next one's 409 checks misfire."""
    orchestrator.inflight_jobs.clear()
    orchestrator.cancelled_jobs.clear()
    orchestrator.inflight_tasks.clear()
    orchestrator.redistill_running = False
    yield
    for task in list(orchestrator.inflight_tasks.values()):
        task.cancel()
    orchestrator.inflight_jobs.clear()
    orchestrator.cancelled_jobs.clear()
    orchestrator.inflight_tasks.clear()
    orchestrator.redistill_running = False


def _raw(url: str, title: str) -> RawItem:
    return RawItem(
        url=url,
        title=title,
        content=f"body {title}",
        published_at=datetime(2026, 7, 1, tzinfo=timezone.utc),
        content_type=ContentType.article,
    )


class Gauge:
    """Records concurrent entries into a stage + the entry order."""

    def __init__(self) -> None:
        self.active = 0
        self.high_water = 0
        self.order: list[str] = []

    def enter(self, label: str) -> None:
        self.active += 1
        self.high_water = max(self.high_water, self.active)
        self.order.append(label)

    def exit(self) -> None:
        self.active -= 1


class GaugedFetcher:
    """Fake fetcher that reports its concurrency through a shared Gauge.

    The `asyncio.sleep` is essential: it yields to the event loop so
    other fetch tasks get a chance to enter while this one is "on the
    network" — that's what makes the high-water mark meaningful.
    """

    def __init__(self, gauge: Gauge, items: list[RawItem], delay: float = 0.02):
        self.gauge = gauge
        self.items = items
        self.delay = delay

    async def fetch(self, source, *, lookback_days: int | None = None) -> list[RawItem]:
        self.gauge.enter(source.id)
        try:
            await asyncio.sleep(self.delay)
            return list(self.items)
        finally:
            self.gauge.exit()


class GaugedDistiller:
    """Fake distiller proving the write/distill stage stays serial."""

    def __init__(self, gauge: Gauge):
        self.gauge = gauge

    async def distill(self, raw: RawItem) -> DistilledItem:
        self.gauge.enter(raw.url)
        try:
            await asyncio.sleep(0.005)
            return DistilledItem(
                title_zh=f"中文:{raw.title}",
                summary_zh="摘要",
                key_points_zh=[],
                tags_zh=[],
            )
        finally:
            self.gauge.exit()


async def _mk_sources(n: int) -> list:
    return [
        await store.create_source(
            name=f"src-{i}", kind="rss", url=f"https://example{i}.com/feed"
        )
        for i in range(n)
    ]


@pytest.mark.asyncio
async def test_fetches_overlap_but_writes_stay_serial(monkeypatch):
    await init_db()
    sources = await _mk_sources(3)

    fetch_gauge = Gauge()
    distill_gauge = Gauge()
    fetchers = {
        s.id: GaugedFetcher(fetch_gauge, [_raw(f"https://items/{s.id}", s.id)])
        for s in sources
    }
    monkeypatch.setattr(registry, "get_fetcher", lambda src: fetchers[src.id])
    monkeypatch.setattr(sync_mod, "get_configured_distiller", lambda: GaugedDistiller(distill_gauge))

    ids = [s.id for s in sources]
    job_id = await store.create_job(None, sources_total=len(ids))
    result = await orchestrator._run_pipeline_for_sources(ids, job_id)

    assert result.status == SyncJobStatus.done
    assert result.items_new == 3
    assert result.items_distilled == 0
    assert not distill_gauge.order
    worker = Processor()
    await worker.start()
    try:
        async with asyncio.timeout(5):
            while (await worker.status()).distill.done != 3:
                await asyncio.sleep(0.01)
    finally:
        await worker.stop()
    assert result.sources_done == 3

    # The point of the two-stage split: fetches overlapped …
    assert fetch_gauge.high_water >= 2, (
        f"expected concurrent fetches, high_water={fetch_gauge.high_water}"
    )
    # … while the DB-write/distill stage never ran two sources at once …
    assert distill_gauge.high_water == 1
    # … and consumed results in the ORIGINAL source order (one item per
    # source; the url tail is the source id).
    assert [u.rsplit("/", 1)[1] for u in distill_gauge.order] == ids


@pytest.mark.asyncio
async def test_slow_source_does_not_block_other_fetches(monkeypatch):
    """The slow source's fetch and the fast sources' fetches overlap —
    the fast ones finish while the slow head is still in flight."""
    await init_db()
    sources = await _mk_sources(3)
    slow_id = sources[0].id

    finished: list[str] = []

    class RecordingFetcher:
        def __init__(self, sid: str, delay: float):
            self.sid = sid
            self.delay = delay

        async def fetch(self, source, *, lookback_days: int | None = None):
            await asyncio.sleep(self.delay)
            finished.append(self.sid)
            return []

    fetchers = {
        s.id: RecordingFetcher(s.id, 0.08 if s.id == slow_id else 0.01)
        for s in sources
    }
    monkeypatch.setattr(registry, "get_fetcher", lambda src: fetchers[src.id])

    ids = [s.id for s in sources]
    job_id = await store.create_job(None, sources_total=len(ids))
    result = await orchestrator._run_pipeline_for_sources(ids, job_id)

    assert result.status == SyncJobStatus.done
    # The fast fetches completed BEFORE the slow head — impossible under
    # the old fully-serial pipeline, where the slow source ran first and
    # alone.
    assert finished[-1] == slow_id
    assert set(finished[:2]) == {sources[1].id, sources[2].id}


@pytest.mark.asyncio
async def test_concurrency_one_restores_serial_fetch(monkeypatch):
    await init_db()
    sources = await _mk_sources(3)

    fetch_gauge = Gauge()
    fetchers = {s.id: GaugedFetcher(fetch_gauge, []) for s in sources}
    monkeypatch.setattr(registry, "get_fetcher", lambda src: fetchers[src.id])
    monkeypatch.setattr(orchestrator.config, "SYNC_FETCH_CONCURRENCY", 1)

    ids = [s.id for s in sources]
    job_id = await store.create_job(None, sources_total=len(ids))
    result = await orchestrator._run_pipeline_for_sources(ids, job_id)

    assert result.status == SyncJobStatus.done
    assert result.sources_done == 3
    assert fetch_gauge.high_water == 1


@pytest.mark.asyncio
async def test_cancel_mid_run_lands_cancelled_on_source_boundary(monkeypatch):
    await init_db()
    sources = await _mk_sources(3)

    release = asyncio.Event()
    started = asyncio.Event()

    class BlockingFetcher:
        async def fetch(self, source, *, lookback_days: int | None = None):
            started.set()
            await release.wait()
            return []

    monkeypatch.setattr(registry, "get_fetcher", lambda src: BlockingFetcher())

    ids = [s.id for s in sources]
    job_id = await store.create_job(None, sources_total=len(ids))
    try:
        task = asyncio.create_task(
            orchestrator._run_pipeline_for_sources(ids, job_id)
        )
        # Wait until at least one fetch is genuinely in flight, then
        # cancel the job and unblock the fetchers.
        await asyncio.wait_for(started.wait(), timeout=2)
        orchestrator.cancelled_jobs.add(job_id)
        release.set()
        result = await asyncio.wait_for(task, timeout=5)
    finally:
        orchestrator.cancelled_jobs.discard(job_id)

    assert result.status == SyncJobStatus.cancelled
    # The head source was already mid-fetch when the cancel landed, so it
    # completes (per-source boundary); everything after it is skipped.
    assert result.sources_done == 1

    job = await store.get_job(job_id)
    assert job is not None
    assert job.status == SyncJobStatus.cancelled


# ----- sync ↔ redistill mutual exclusion -----------------------------------

class _EmptyFetcher:
    async def fetch(self, source, *, lookback_days: int | None = None):
        return []


@pytest.mark.asyncio
async def test_key_rejection_disables_distillation_across_sources(monkeypatch):
    await init_db()
    sources = await _mk_sources(2)
    calls = []

    class RejectedDistiller:
        async def distill(self, raw: RawItem) -> DistilledItem:
            calls.append(raw.url)
            raise DistillerKeyInvalid("test rejection")

    def get_fetcher(source):
        return GaugedFetcher(Gauge(), [_raw(f"https://items/{source.id}", source.id)])

    monkeypatch.setattr(registry, "get_fetcher", get_fetcher)
    monkeypatch.setattr(sync_mod, "get_configured_distiller", RejectedDistiller)
    job_id = await store.create_job(None, sources_total=len(sources))
    result = await orchestrator._run_pipeline_for_sources([s.id for s in sources], job_id)

    worker = Processor()
    await worker.start()
    try:
        async with asyncio.timeout(5):
            while not worker.key_invalid:
                await asyncio.sleep(0.01)
        state = await worker.status()
        assert state.distill.failed == 1 and state.distill.queued == 1
    finally:
        await worker.stop()
    assert len(calls) == 1
    assert result.status == SyncJobStatus.done
    assert result.items_new == 2
    assert result.items_distilled == 0


@pytest.mark.asyncio
async def test_failed_scheduled_pipeline_preserves_progress_and_releases_slot(monkeypatch):
    await init_db()
    await _mk_sources(2)
    monkeypatch.setattr(orchestrator, "is_app_ready", True)

    async def crash(source_ids, job_id, **kwargs):
        await store.update_job_progress(job_id, items_new=3, items_distilled=1, sources_done=1)
        raise RuntimeError("test failure")

    monkeypatch.setattr(orchestrator, "_run_pipeline_for_sources", crash)
    await orchestrator.run_all_sync_background()

    (job,) = await store.list_recent_jobs()
    assert job.status == SyncJobStatus.error
    assert (job.sources_total, job.sources_done) == (2, 1)
    assert (job.items_new, job.items_distilled) == (3, 1)
    assert not await store.is_any_job_running()
    assert not orchestrator.inflight_tasks


@pytest.mark.asyncio
async def test_shutdown_drains_a_scheduled_pipeline(monkeypatch):
    await init_db()
    await _mk_sources(1)
    monkeypatch.setattr(orchestrator, "is_app_ready", True)
    fetching = asyncio.Event()

    class BlockingFetcher:
        async def fetch(self, source, *, lookback_days: int | None = None):
            fetching.set()
            await asyncio.Event().wait()
            return []

    monkeypatch.setattr(registry, "get_fetcher", lambda source: BlockingFetcher())
    tick = asyncio.create_task(orchestrator.run_all_sync_background())
    await asyncio.wait_for(fetching.wait(), timeout=2)

    await orchestrator.drain_inflight(grace_sec=0)
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(tick, timeout=2)
    (job,) = await store.list_recent_jobs()
    assert job.status == SyncJobStatus.cancelled
    assert not orchestrator.inflight_tasks


@pytest.mark.asyncio
async def test_sync_rejected_while_a_redistill_is_running(monkeypatch):
    """A redistill batch holds the slot → a sync must be rejected with 409.

    Both drive the same `progress_store` and the same provider quota, so
    running them together would let one run's `end_run` close the other's
    SSE framing while it is still working.
    """
    await init_db()
    src = (await _mk_sources(1))[0]
    monkeypatch.setattr(registry, "get_fetcher", lambda s: _EmptyFetcher())

    orchestrator.redistill_running = True
    with pytest.raises(HTTPException) as exc:
        await orchestrator.start_sync(source_id=src.id)
    assert exc.value.status_code == 409


@pytest.mark.asyncio
async def test_redistill_rejected_while_a_sync_job_is_registered(monkeypatch):
    """A registered sync job → a redistill must be rejected with 409."""
    await init_db()
    await _mk_sources(1)
    monkeypatch.setattr(registry, "get_fetcher", lambda s: _EmptyFetcher())

    job_id = await store.create_job(None, sources_total=1)
    orchestrator.inflight_jobs.add(job_id)

    with pytest.raises(HTTPException) as exc:
        await orchestrator.claim_redistill_slot()
    assert exc.value.status_code == 409
    # The failed claim must NOT leave the slot held.
    assert orchestrator.redistill_running is False


@pytest.mark.asyncio
async def test_redistill_cannot_overtake_a_sync_that_is_mid_claim(monkeypatch):
    """The race this pins down.

    `start_sync` claims its slot under `sync_lock`, but its claim
    sequence contains an `await` (the job row insert). A redistill that
    arrived during that window used to see an empty `inflight_jobs`,
    pass its check and start — so both ran at once, sharing the
    progress_store.

    Now the redistill's check-and-claim happens under the SAME lock, so
    it has to wait for the sync to finish claiming, and by then the
    sync's job is registered and the redistill is rejected.
    """
    await init_db()
    src = (await _mk_sources(1))[0]
    monkeypatch.setattr(registry, "get_fetcher", lambda s: _EmptyFetcher())

    entered = asyncio.Event()
    release = asyncio.Event()
    real_create_job = store.create_job

    async def slow_create_job(*args, **kwargs):
        # Park the sync INSIDE its critical section, holding sync_lock.
        entered.set()
        await release.wait()
        return await real_create_job(*args, **kwargs)

    monkeypatch.setattr(store, "create_job", slow_create_job)

    sync_task = asyncio.create_task(orchestrator.start_sync(source_id=src.id))
    await asyncio.wait_for(entered.wait(), timeout=2)

    # A redistill arriving now must NOT be able to claim the slot.
    redistill_task = asyncio.create_task(orchestrator.claim_redistill_slot())
    await asyncio.sleep(0.05)
    assert not redistill_task.done(), (
        "redistill claimed the slot while a sync was mid-claim — the "
        "check-and-claim is not atomic against start_sync"
    )

    # Let the sync finish claiming; the redistill must then be rejected.
    release.set()
    await asyncio.wait_for(sync_task, timeout=5)

    with pytest.raises(HTTPException) as exc:
        await asyncio.wait_for(redistill_task, timeout=5)
    assert exc.value.status_code == 409
    assert orchestrator.redistill_running is False


# ----- hard cancellation must not strand the job row ------------------------

@pytest.mark.asyncio
async def test_hard_cancelled_job_lands_cancelled_not_running(monkeypatch):
    """A task cancelled mid-flight must still land its job row.

    `asyncio.CancelledError` derives from `BaseException`, so the
    per-source `except Exception` inside the pipeline does NOT catch it
    and the normal `finish_job` call was skipped — leaving the row at
    status='running'. While that stale row existed,
    `is_any_job_running()` returned True and every `POST /api/sync`
    answered 409 until the next boot's orphan sweep.
    """
    await init_db()
    sources = await _mk_sources(1)
    started = asyncio.Event()

    class BlockingFetcher:
        async def fetch(self, source, *, lookback_days: int | None = None):
            started.set()
            await asyncio.Event().wait()  # block forever
            return []

    monkeypatch.setattr(registry, "get_fetcher", lambda src: BlockingFetcher())

    job_id = await store.create_job(None, sources_total=1)
    task = asyncio.create_task(
        orchestrator._run_pipeline_for_sources([s.id for s in sources], job_id)
    )
    await asyncio.wait_for(started.wait(), timeout=2)

    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=5)

    # The row must be a terminal state — NOT 'running'.
    job = await store.get_job(job_id)
    assert job is not None
    assert job.status == SyncJobStatus.cancelled, (
        f"job row stranded at {job.status!r} after a hard cancel"
    )

    # And the practical consequence: a later sync is not blocked by it.
    assert await store.is_any_job_running() is False


# ----- the sync lock must not be bound to a single event loop ----------------

@pytest.mark.asyncio
async def test_sync_lock_is_usable_from_a_second_event_loop():
    """Regression: the sync lock used to be one module-level
    `asyncio.Lock`.

    CPython's asyncio primitives bind themselves to the first loop that
    *contends* for them (`_LoopBoundMixin._get_loop`) and raise
    `RuntimeError: ... is bound to a different event loop` on every
    later loop. The sidecar runs a single loop for the whole process, so
    this never showed up in production — but it made the test suite
    order-dependent: whichever test contended the lock first bound it,
    and the next test's loop blew up.
    """
    # Contend for the lock in THIS loop so it binds here.
    async with orchestrator.get_sync_lock():
        pass

    # Now drive a brand-new event loop and contend again.
    async def contend() -> bool:
        async with orchestrator.get_sync_lock():
            return True

    def in_new_loop() -> bool:
        return asyncio.run(contend())

    # Must not raise RuntimeError.
    result = await asyncio.get_running_loop().run_in_executor(None, in_new_loop)
    assert result is True
