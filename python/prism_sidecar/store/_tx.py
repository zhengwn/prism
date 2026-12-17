"""Atomic write transactions for the shared aiosqlite connection.

The sidecar shares one aiosqlite writer for the whole process
(:func:`prism_sidecar.db.get_db`), and every store write used to end
with a bare ``await db.commit()``. On a shared connection that has two
failure modes, both of which produced real bugs:

1. **No rollback, anywhere.** A multi-statement write that failed
   halfway (a UNIQUE(url) conflict, a missing FTS table on a
   partially-migrated DB) left its partial work sitting in the
   connection's ambient transaction. The *next* unrelated write
   anywhere in the process — a job-progress update, a ``set_meta``, a
   ``PATCH /api/items/{id}`` — called ``commit()`` and durably
   persisted the half-written row. The result was a "ghost" item: it
   existed in ``items`` but had no FTS5 index row (so search could
   never find it) and NULL Chinese fields. ``stats.new_items`` was
   not incremented either, because the counter only moves after the
   store call returns.

2. **No isolation between writers.** Two tasks writing at the same
   time share ONE transaction, so one task's rollback would discard
   the other task's pending work, and one task's commit would
   persist the other's half-written state. The pipeline's "strictly
   serial write stage" only serialised the *pipeline's* tasks — HTTP
   route writers run on the same connection in the same event loop and
   were never covered by that invariant.

:func:`write_transaction` fixes both: it serialises writers behind a
per-event-loop lock and wraps each statement sequence in an explicit
transaction that is rolled back on any error.

Why an explicit ``BEGIN IMMEDIATE`` instead of relying on the driver's
implicit transactions: the connection uses sqlite3's default
``isolation_level=""``, where the driver auto-``BEGIN``s before the
first DML statement. That implicit transaction starts at whichever
write happens to come first, so a failure's rollback would also
discard unrelated pending work. Taking the write lock FIRST and then
issuing an explicit ``BEGIN IMMEDIATE`` makes the transaction
boundaries exactly the ones we chose.

Note on nesting: ``asyncio.Lock`` is not reentrant, so a store
function must not call another store *write* function while holding the
transaction. Store readers use their own connection and see committed
data. Read your own writes through the transaction connection.
"""

from __future__ import annotations

import asyncio
import weakref
from contextlib import asynccontextmanager
from typing import AsyncIterator

import aiosqlite

from prism_sidecar.db import get_db

# Per-event-loop write lock.
#
# CPython's asyncio primitives bind themselves to the first loop that
# *contends* for them (`_LoopBoundMixin._get_loop`) and then raise
# ``RuntimeError: ... is bound to a different event loop`` on every
# later loop. The sidecar runs one loop for the whole process, so that
# never showed up in production — but it made the test suite
# order-dependent. Same per-loop pattern as `_http.py`'s shared httpx
# client and `orchestrator.get_sync_lock()`.
_write_locks: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Lock]" = (
    weakref.WeakKeyDictionary()
)


def get_write_lock() -> asyncio.Lock:
    """The write lock for the running event loop.

    Always call this instead of holding a module-level ``asyncio.Lock``
    — the accessor is what keeps the lock bound to the loop that uses
    it.
    """
    loop = asyncio.get_running_loop()
    lock = _write_locks.get(loop)
    if lock is None:
        lock = asyncio.Lock()
        _write_locks[loop] = lock
    return lock


@asynccontextmanager
async def write_transaction() -> AsyncIterator[aiosqlite.Connection]:
    """Run a write sequence atomically on the shared connection.

    Usage::

        async with write_transaction() as db:
            await db.execute("UPDATE items SET ... WHERE id = ?", (item_id,))
            await db.execute("INSERT INTO item_tags ...", (item_id, tag))

    On success the statements are committed together. On ANY exception
    they are rolled back, so a failed sequence can never be half-written
    and later persisted by an unrelated ``commit()``.

    Writers are serialised: only one write sequence is in flight on the
    connection at a time, so a rollback can never discard another
    writer's pending work and a commit can never publish another
    writer's half-finished state.
    """
    async with get_write_lock():
        db = get_db()
        # Clear any ambient transaction left behind by an earlier
        # failed sequence before taking an explicit one. Safe: the
        # write lock guarantees no other writer has pending work.
        await db.rollback()
        try:
            await db.execute("BEGIN IMMEDIATE")
            yield db
            await db.commit()
        except BaseException:
            # Includes CancelledError — a cancelled write must not
            # leave a partial row behind either.
            await db.rollback()
            raise


__all__ = ["get_write_lock", "write_transaction"]
