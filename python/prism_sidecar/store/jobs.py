"""Sync jobs (aggregated runs) + per-source sync_log history."""

from __future__ import annotations

import logging
import sqlite3
from datetime import datetime, timezone
from typing import Optional

from prism_sidecar.db import get_read_db
from prism_sidecar.models import SyncJobStatus, SyncLogEntry, SyncResult
from prism_sidecar.store._shared import _new_id
from prism_sidecar.store._tx import write_transaction

log = logging.getLogger(__name__)


async def create_job(source_id: Optional[str], *, sources_total: int = 0) -> str:
    """Create a sync_jobs row and return the job_id.

    ``sources_total`` is written at creation time so a client polling
    GET /api/sync/{job_id} mid-run sees "done/total" instead of "0/0".
    Every caller knows its source list before creating the job; the
    column used to be written only by `finish_job`, which made the
    running-state response lie until the job ended.
    """
    job_id = _new_id("job")
    async with write_transaction() as tx:
        await tx.execute(
            """
            INSERT INTO sync_jobs (job_id, source_id, status, started_at, sources_total)
            VALUES (?, ?, 'running', ?, ?)
            """,
            (job_id, source_id, datetime.now(timezone.utc).isoformat(), sources_total),
        )
    return job_id


async def finish_job(
    job_id: str,
    *,
    status: SyncJobStatus,
    items_new: int | None = None,
    items_distilled: int | None = None,
    sources_total: int | None = None,
    sources_done: int | None = None,
    error: Optional[str] = None,
) -> None:
    async with write_transaction() as tx:
        await tx.execute(
            """
            UPDATE sync_jobs
            SET status = ?, finished_at = ?, items_new = COALESCE(?, items_new),
                items_distilled = COALESCE(?, items_distilled),
                sources_total = COALESCE(?, sources_total),
                sources_done = COALESCE(?, sources_done), error = ?
            WHERE job_id = ?
            """,
            (
                status.value,
                datetime.now(timezone.utc).isoformat(),
                items_new,
                items_distilled,
                sources_total,
                sources_done,
                error,
                job_id,
            ),
        )


async def update_job_progress(
    job_id: str,
    *,
    items_new: int,
    items_distilled: int,
    sources_done: int,
) -> None:
    """Update a job's running counters."""
    async with write_transaction() as tx:
        await tx.execute(
            """
            UPDATE sync_jobs
            SET items_new = ?, items_distilled = ?, sources_done = ?
            WHERE job_id = ?
            """,
            (items_new, items_distilled, sources_done, job_id),
        )


# Count from the indexed source logs so polling, recent jobs and interrupted
# runs always use the same persisted breakdown.
_JOB_SELECT = """
    SELECT j.*,
        (SELECT COUNT(*) FROM sync_log WHERE job_id=j.job_id
            AND error IS NOT NULL AND error != 'disabled') AS failed_sources,
        (SELECT COALESCE(SUM(failed_fetch), 0) FROM sync_log WHERE job_id=j.job_id) AS failed_fetch,
        (SELECT COALESCE(SUM(failed_insert), 0) FROM sync_log WHERE job_id=j.job_id) AS failed_insert,
        (SELECT COALESCE(SUM(failed_distill), 0) FROM sync_log WHERE job_id=j.job_id) AS failed_distill
    FROM sync_jobs AS j
"""


async def get_job(job_id: str) -> Optional[SyncResult]:
    cur = await get_read_db().execute(_JOB_SELECT + " WHERE j.job_id = ?", (job_id,))
    cur.row_factory = sqlite3.Row
    row = await cur.fetchone()
    return SyncResult.model_validate(dict(row)) if row else None


async def list_recent_jobs(limit: int = 10) -> list[SyncResult]:
    """Recent sync jobs (aggregated per run), newest first."""
    cur = await get_read_db().execute(
        _JOB_SELECT + " ORDER BY j.started_at DESC LIMIT ?", (int(limit),)
    )
    cur.row_factory = sqlite3.Row
    return [SyncResult.model_validate(dict(row)) for row in await cur.fetchall()]


async def is_any_job_running() -> bool:
    """True if any sync_jobs row is currently in 'running' state."""
    db = get_read_db()
    cur = await db.execute(
        "SELECT 1 FROM sync_jobs WHERE status = 'running' LIMIT 1"
    )
    return (await cur.fetchone()) is not None


async def fail_orphan_running_jobs() -> int:
    """Mark leftover 'running' jobs as errored. Returns the count fixed.

    Called once at startup (lifespan). If the sidecar crashed or was
    killed mid-sync, its job row stays 'running' forever — and because
    `is_any_job_running()` treats that row as an active sync, every
    subsequent /api/sync would 409 until the DB was hand-edited. No
    such job can actually be running at startup (jobs live only in
    this process), so flipping them to 'error' is always safe.
    """
    async with write_transaction() as tx:
        cur = await tx.execute(
            """
            UPDATE sync_jobs
            SET status = 'error', finished_at = ?,
                error = 'orphaned: sidecar exited mid-run'
            WHERE status = 'running'
            """,
            (datetime.now(timezone.utc).isoformat(),),
        )
    if cur.rowcount:
        log.warning(
            "[store] marked %d orphaned running sync job(s) as error", cur.rowcount
        )
    return cur.rowcount


async def write_sync_log(
    *,
    source_id: Optional[str],
    job_id: Optional[str],
    started_at: str,
    finished_at: Optional[str],
    items_new: int,
    items_distilled: int,
    error: Optional[str],
    failed_fetch: int = 0,
    failed_insert: int = 0,
    failed_distill: int = 0,
) -> None:
    async with write_transaction() as tx:
        await tx.execute(
            """
            INSERT INTO sync_log
                (source_id, job_id, started_at, finished_at, items_new, items_distilled, error,
                 failed_fetch, failed_insert, failed_distill)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (source_id, job_id, started_at, finished_at, items_new, items_distilled, error,
             failed_fetch, failed_insert, failed_distill),
        )


async def list_sync_history(
    limit: int = 10, *, source_id: str | None = None, failures_only: bool = False
) -> list[SyncLogEntry]:
    filters = ["source_id = ?"] if source_id is not None else []
    if failures_only:
        filters.append("error IS NOT NULL AND error != 'disabled'")
    where = " WHERE " + " AND ".join(filters) if filters else ""
    params = (source_id, limit) if source_id is not None else (limit,)
    cur = await get_read_db().execute(
        "SELECT id, source_id, started_at, finished_at, items_new, items_distilled, "
        "error, failed_fetch, failed_insert, failed_distill FROM sync_log"
        + where + " ORDER BY id DESC LIMIT ?",
        params,
    )
    cur.row_factory = sqlite3.Row
    return [SyncLogEntry.model_validate(dict(row)) for row in await cur.fetchall()]
