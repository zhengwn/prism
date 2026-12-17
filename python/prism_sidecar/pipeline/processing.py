"""Durable local work. One consumer per stage, with no DB lock during model calls."""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timezone
from typing import Literal

import aiosqlite
from fastapi import HTTPException
from pydantic import Field

from prism_sidecar import privacy, search, settings, store, webhooks
from prism_sidecar.db import get_read_db
from prism_sidecar.distillers.base import Distiller, DistillerKeyInvalid, LitellmDistiller
from prism_sidecar.fetchers.base import RawItem
from prism_sidecar.models import _CamelBase
from prism_sidecar.pipeline import sync
from prism_sidecar.progress import progress_store
from prism_sidecar.quality import PENDING_SQL
from prism_sidecar.store._tx import write_transaction

log = logging.getLogger(__name__)


class RetryTask(_CamelBase):
    item_id: str
    stage: Literal["distill", "embed"]
    title: str
    source: str
    state: Literal["failed", "cancelled"]
    attempts: int
    error: str | None


async def retry_tasks(limit: int, offset: int) -> list[RetryTask]:
    rows = await get_read_db().execute_fetchall(
        "SELECT p.item_id,p.stage,i.title_en,s.name,p.state,p.attempts,p.error "
        "FROM processing p JOIN items i ON i.id=p.item_id JOIN sources s ON s.id=i.source_id "
        "WHERE p.state IN ('failed','cancelled') ORDER BY p.state DESC,p.item_id,p.stage LIMIT ? OFFSET ?",
        (limit, offset),
    )
    return [
        RetryTask(item_id=item, stage=stage, title=title, source=source, state=state, attempts=n, error=error)
        for item, stage, title, source, state, n, error in rows
    ]


class Control(_CamelBase):
    action: Literal["pause", "resume", "retry", "cancel", "limit", "retryTask"]
    item_id: str | None = None
    stage: Literal["distill", "embed"] | None = None
    source_id: str | None = None
    daily_limit: int | None = Field(None, ge=0, le=1_000_000)


class Counts(_CamelBase):
    queued: int = 0
    running: int = 0
    done: int = 0
    failed: int = 0
    cancelled: int = 0


class Status(_CamelBase):
    distill: Counts
    embed: Counts
    paused_sources: list[str]
    daily_limit: int
    used: int
    configured: bool
    vectors_available: bool
    key_invalid: bool


def today() -> str:
    return datetime.now().date().isoformat()


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


async def reserve_call(tx: aiosqlite.Connection) -> bool:
    """Charge an attempt before leaving the process, shared by both workers and semantic queries."""
    day = today()
    budget = await tx.execute(
        "UPDATE processing_budget SET day=?,used=CASE WHEN day=? THEN used+1 ELSE 1 END "
        "WHERE daily_limit=0 OR day!=? OR used<daily_limit",
        (day, day, day),
    )
    return budget.rowcount == 1


class Processor:
    def __init__(self) -> None:
        self.lock = asyncio.Lock()
        self.workers: list[asyncio.Task] = []
        self.active: dict[str, asyncio.Task] = {}
        self.key_invalid = False
        self.stopping = False
        self._model: Distiller | None = None
        self._config: dict | None = None

    def model(self) -> Distiller | None:
        # Keep the adapter's rate limiter alive across sequential requests.
        cfg = settings.load_active_provider()
        if self._model is None or self._config != cfg:
            self._config = cfg
            self._model = sync.get_configured_distiller()
            if isinstance(self._model, LitellmDistiller):
                self._model.use_queue_retries()
        return self._model

    async def start(self) -> None:
        async with write_transaction() as tx:
            # A completed result and its 'done' transition share a transaction.
            await tx.execute("UPDATE processing SET state='queued' WHERE state='running'")
        self.workers = [asyncio.create_task(self._loop(stage)) for stage in ("distill", "embed")]

    async def stop(self) -> None:
        self.stopping = True
        for worker in self.workers:
            worker.cancel()
        await asyncio.gather(*self.workers, return_exceptions=True)
        if progress_store.snapshot()["isRunning"]:
            await progress_store.end_run(finished_at_iso=now())

    async def status(self) -> Status:
        db = get_read_db()
        counts = {"distill": Counts(), "embed": Counts()}
        async with db.execute("SELECT stage,state,count(*) FROM processing GROUP BY stage,state") as rows:
            async for stage, state, count in rows:
                setattr(counts[stage], state, count)
        paused = await db.execute_fetchall("SELECT source_id FROM processing_paused")
        ((day, used, limit),) = await db.execute_fetchall("SELECT day,used,daily_limit FROM processing_budget")
        return Status(
            **counts,
            paused_sources=[row[0] for row in paused],
            daily_limit=limit,
            used=used if day == today() else 0,
            configured=settings.is_provider_configured(settings.load_active_provider()["provider"]),
            vectors_available=search.available(),
            key_invalid=self.key_invalid,
        )

    async def control(self, cmd: Control) -> None:
        async with self.lock:
            async with write_transaction() as tx:
                if cmd.action == "limit":
                    if cmd.daily_limit is None:
                        raise HTTPException(422, "dailyLimit required")
                    await tx.execute("UPDATE processing_budget SET daily_limit=?", (cmd.daily_limit,))
                elif cmd.action in ("pause", "resume"):
                    if not cmd.source_id or not await tx.execute_fetchall(
                        "SELECT 1 FROM sources WHERE id=?", (cmd.source_id,)
                    ):
                        raise HTTPException(404, "source not found")
                    await tx.execute(
                        "INSERT OR IGNORE INTO processing_paused VALUES (?)"
                        if cmd.action == "pause"
                        else "DELETE FROM processing_paused WHERE source_id=?",
                        (cmd.source_id,),
                    )
                elif cmd.action == "retryTask":
                    if not cmd.item_id or not cmd.stage:
                        raise HTTPException(422, "itemId and stage required")
                    changed = await tx.execute(
                        "UPDATE processing SET state='queued',attempts=0,error=NULL,next_try=0 "
                        "WHERE item_id=? AND stage=? AND state IN ('failed','cancelled')",
                        (cmd.item_id, cmd.stage),
                    )
                    if not changed.rowcount:
                        raise HTTPException(409, "task no longer retryable")
                    self.key_invalid = False
                elif cmd.action == "cancel":
                    await tx.execute("UPDATE processing SET state='cancelled' WHERE state IN ('queued','running')")
                else:
                    await tx.execute(
                        "UPDATE processing SET state='queued',attempts=0,error=NULL,next_try=0 "
                        "WHERE state IN ('failed','cancelled')"
                    )
                    self.key_invalid = False
            if cmd.action == "cancel":
                for task in list(self.active.values()):
                    task.cancel()
                await asyncio.gather(*self.active.values(), return_exceptions=True)
                if progress_store.snapshot()["isRunning"]:
                    await progress_store.end_run(finished_at_iso=now(), error="cancelled")

    async def enqueue_missing(self, stage: Literal["distill", "embed"], limit: int) -> tuple[int, str]:
        async with self.lock:
            if stage == "distill" and progress_store.snapshot()["isRunning"]:
                raise HTTPException(409, "distillation is running")
            condition = (
                PENDING_SQL
                if stage == "distill"
                else "distilled_at IS NOT NULL AND id NOT IN (SELECT item_id FROM items_vec)"
            )
            async with write_transaction() as tx:
                cur = await tx.execute(
                    "INSERT INTO processing(item_id,stage) SELECT id,? FROM items WHERE "
                    + condition
                    + " AND source_id NOT IN (SELECT source_id FROM processing_paused) "
                    "ORDER BY fetched_at,id LIMIT ? ON CONFLICT(item_id,stage) DO UPDATE SET "
                    "state='queued',attempts=0,error=NULL,next_try=0 WHERE state NOT IN ('running','queued')",
                    (stage, limit),
                )
                count = cur.rowcount
            started = now()
            if stage == "distill":
                self.key_invalid = False
                await progress_store.begin_run(pending=count, started_at_iso=started)
                if not count:
                    await progress_store.end_run(finished_at_iso=now())
            return count, started

    async def _claim(self, stage: str) -> tuple | None:
        # Avoid taking SQLite's writer lock on every idle tick.
        sql = (
            "SELECT p.item_id,p.attempts,p.notify FROM processing p JOIN items i ON i.id=p.item_id "
            "WHERE p.stage=? AND p.state='queued' AND p.next_try<=? AND i.source_id NOT IN "
            "(SELECT source_id FROM processing_paused) ORDER BY p.next_try,p.rowid LIMIT 1"
        )
        rows = await get_read_db().execute_fetchall(sql, (stage, time.time()))
        if not rows:
            return None
        choices = await privacy.read()
        if not (choices.distillation if stage=="distill" else choices.vectors):
            return None
        if (
            stage == "distill"
            and (self.key_invalid or self.model() is None)
            or stage == "embed"
            and not search.available()
        ):
            return None
        async with write_transaction() as tx:
            item_id, attempts, notify = rows[0]
            if not await reserve_call(tx):
                return None
            claimed = await tx.execute(
                "UPDATE processing SET state='running',attempts=attempts+1 "
                "WHERE item_id=? AND stage=? AND state='queued'",
                (item_id, stage),
            )
            if not claimed.rowcount:
                await tx.execute("UPDATE processing_budget SET used=used-1")
                return None
            return item_id, attempts + 1, notify

    async def _process(self, stage: str, item_id: str, attempts: int, notify: bool) -> None:
        try:
            if stage == "embed":
                if not await search.embed_item(item_id):
                    raise RuntimeError("embedding failed")
                return
            item = await store.get_item(item_id)
            if item is None:
                return
            if not progress_store.snapshot()["isRunning"]:
                await progress_store.begin_run(pending=0, started_at_iso=now())
            await progress_store.item_started(title=item.title_en, source=item.source_name)
            model = self.model()
            if model is None:
                raise RuntimeError("provider unavailable")
            raw = RawItem(
                url=item.url,
                title=item.title_en,
                published_at=item.published_at,
                content=await store.get_item_content(item_id) or item.summary_en or item.title_en,
                author=item.author,
                metadata=item.metadata_json or {},
                content_type=item.content_type,
                duration_sec=item.duration_sec,
            )
            async with asyncio.timeout(120):
                distilled = await model.distill(raw)
            if not await store.update_item_distilled(item_id, distilled, queued=True):
                return
            await progress_store.item_succeeded()
        except Exception as exc:
            rejected = isinstance(exc, DistillerKeyInvalid)
            terminal = rejected or attempts >= 3
            async with write_transaction() as tx:
                await tx.execute(
                    "UPDATE processing SET state=?,error=?,next_try=?,notify=? "
                    "WHERE item_id=? AND stage=? AND state='running'",
                    (
                        "failed" if terminal else "queued",
                        type(exc).__name__,
                        time.time() + 5 * attempts,
                        0 if terminal else notify,
                        item_id,
                        stage,
                    ),
                )
            if rejected:
                self.key_invalid = True
            if not terminal:
                return
            if stage == "distill":
                await progress_store.item_failed()
        if notify:
            await webhooks.dispatch_for_items([item_id])

    async def _finish_if_idle(self) -> None:
        error = "key_invalid" if self.key_invalid else None
        if not error:
            state = await self.status()
            if state.distill.queued:
                if state.daily_limit and state.used >= state.daily_limit:
                    error = "limit"
                elif (
                    (await privacy.read()).distillation and await get_read_db().execute_fetchall(
                        "SELECT 1 FROM processing p JOIN items i ON i.id=p.item_id "
                        "WHERE stage='distill' AND state='queued' AND source_id NOT IN "
                        "(SELECT source_id FROM processing_paused) LIMIT 1"
                    )
                    and self.model() is not None
                ):
                    # Still in retry backoff, do not emit a false completion.
                    return
                else:
                    error = "paused"
        await progress_store.end_run(finished_at_iso=now(), error=error)

    async def _loop(self, stage: str) -> None:
        while not self.stopping:
            try:
                async with self.lock:
                    job = await self._claim(stage)
                    if job:
                        self.active[stage] = asyncio.create_task(self._process(stage, *job))
                    elif stage == "distill" and progress_store.snapshot()["isRunning"]:
                        await self._finish_if_idle()
                if not job:
                    await asyncio.sleep(1)
                    continue
                try:
                    await self.active[stage]
                except asyncio.CancelledError:
                    if self.stopping:
                        raise
                finally:
                    self.active.pop(stage, None)
            except Exception:
                log.exception("Processing worker failed (%s)", stage)
                # A transient write failure during failure bookkeeping must
                # not strand a claimed task until the next app restart.
                try:
                    async with write_transaction() as tx:
                        await tx.execute(
                            "UPDATE processing SET state='queued' WHERE state='running' AND stage=?",
                            (stage,),
                        )
                except Exception:
                    log.exception("Cannot release %s task", stage)
                await asyncio.sleep(2)
