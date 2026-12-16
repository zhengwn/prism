"""Store write-transaction discipline (v0.5.x hardening).

The sidecar keeps ONE aiosqlite connection for the whole process, and
every store function used to end with a bare ``await db.commit()`` with
no rollback anywhere. On a shared connection that produced two real
failure modes:

1. A multi-statement write that failed halfway left its partial work
   in the connection's ambient transaction, where the NEXT unrelated
   write anywhere in the process published it. The classic symptom was
   a "ghost" item: present in ``items`` (so the inbox showed it) but
   with no FTS5 index row (so search could never find it) and NULL
   Chinese fields.

2. Two writers shared ONE transaction, so a rollback could discard
   another writer's pending work and a commit could publish another
   writer's half-finished state.

These tests pin down the fix: every write sequence runs inside an
explicit transaction that is rolled back on any error, and writers are
serialised.
"""

from __future__ import annotations

import asyncio
import sqlite3
from contextlib import closing
from datetime import datetime, timezone

import pytest

from prism_sidecar import embeddings as emb
from prism_sidecar import store
from prism_sidecar.db import close_db, init_db
from prism_sidecar.fetchers.base import RawItem
from prism_sidecar.models import ContentType
from prism_sidecar.store._tx import write_transaction


def _raw(url: str, title: str) -> RawItem:
    return RawItem(
        url=url,
        title=title,
        content=f"body {title}",
        published_at=datetime(2026, 6, 5, tzinfo=timezone.utc),
        content_type=ContentType.article,
    )


# ----- a failed write must not leave a half-written row --------------------

@pytest.mark.asyncio
async def test_failed_item_insert_leaves_no_ghost_row(monkeypatch):
    """The item row and its FTS index row are one unit. If the index
    write fails, the item must not exist either."""
    import prism_sidecar.store.items as items_mod

    await init_db()
    src = await store.create_source("S", "rss", "https://x")

    async def boom(db, item_id: str) -> None:
        raise RuntimeError("no such table: items_fts")

    monkeypatch.setattr(items_mod, "_fts_upsert", boom)

    with pytest.raises(RuntimeError):
        await store.insert_item_from_raw(src, _raw("https://ex/1", "t1"))

    assert await store.list_items() == [], "a failed insert left a ghost row"


@pytest.mark.asyncio
@pytest.mark.parametrize("load_vector_extension", [True, False])
async def test_store_readers_do_not_see_an_item_pending_rollback(monkeypatch, load_vector_extension):
    from prism_sidecar.store import items as items_mod

    if not load_vector_extension:
        async def unavailable(connection):
            raise sqlite3.OperationalError("test disabled extension")

        monkeypatch.setattr("prism_sidecar.db._load_vec", unavailable)

    await init_db()
    source = await store.create_source("S", "rss", "https://x")
    inserted = asyncio.Event()
    release = asyncio.Event()

    async def fail_fts_write(db, item_id):
        inserted.set()
        await release.wait()
        raise RuntimeError("test interrupted index update")

    monkeypatch.setattr(items_mod, "_fts_upsert", fail_fts_write)
    writer = asyncio.create_task(store.insert_item_from_raw(source, _raw("https://ex/1", "Text")))
    try:
        await asyncio.wait_for(inserted.wait(), timeout=2)
        assert await store.list_items() == []
        assert (await store.get_source(source.id)).item_count == 0
    finally:
        release.set()
        with pytest.raises(RuntimeError, match="test interrupted index update"):
            await asyncio.wait_for(writer, timeout=2)

    assert await store.list_items() == []


@pytest.mark.asyncio
async def test_failed_write_is_not_published_by_a_later_unrelated_commit(monkeypatch):
    """The regression that motivated explicit transactions.

    Before the fix, the failed insert's partial work stayed pending in
    the connection's ambient transaction, and the next unrelated write
    (here: a `set_meta`) called `commit()` and durably published the
    half-written item row.
    """
    import prism_sidecar.store.items as items_mod

    await init_db()
    src = await store.create_source("S", "rss", "https://x")

    async def boom(db, item_id: str) -> None:
        raise RuntimeError("no such table: items_fts")

    monkeypatch.setattr(items_mod, "_fts_upsert", boom)

    with pytest.raises(RuntimeError):
        await store.insert_item_from_raw(src, _raw("https://ex/1", "t1"))

    # An entirely unrelated write elsewhere in the process commits.
    await store.set_meta("unrelated-key", "unrelated-value")

    # The half-written item must STILL be absent.
    assert await store.list_items() == [], (
        "a later unrelated commit published the failed write's partial row"
    )
    # And the unrelated write itself did land.
    assert await store.get_meta("unrelated-key") == "unrelated-value"


@pytest.mark.asyncio
async def test_failed_vector_upsert_keeps_the_existing_vector(monkeypatch):
    """`upsert_item_vector` is a DELETE + INSERT pair (vec0 has no
    UPSERT). If the INSERT fails, the DELETE must be rolled back too —
    otherwise the item silently loses its embedding and disappears from
    semantic search."""
    import prism_sidecar.store.vectors as vectors_mod

    await init_db()
    src = await store.create_source("S", "rss", "https://x")
    item_id = await store.insert_item_from_raw(src, _raw("https://ex/1", "t1"))

    good = [0.0] * emb.EMBED_DIM
    good[0] = 1.0
    await store.upsert_item_vector(item_id, good)
    assert await store.count_vectors() == 1

    # Now make the INSERT fail: a blob of the wrong dimension.
    # sqlite-vec rejects it with "Dimension mismatch …".
    monkeypatch.setattr(
        vectors_mod, "_serialize_vec", lambda vec: b"\x00" * 8
    )
    with pytest.raises(sqlite3.OperationalError):
        await store.upsert_item_vector(item_id, [0.0] * emb.EMBED_DIM)

    # The original vector must still be there.
    assert await store.count_vectors() == 1, (
        "the failed upsert deleted the item's existing vector"
    )


# ----- writers must be serialised ------------------------------------------

@pytest.mark.asyncio
async def test_write_transaction_serialises_writers():
    """Two write sequences must not interleave on the shared connection.

    Without serialisation they share one transaction, so one writer's
    rollback would discard the other's pending work and one writer's
    commit would publish the other's half-finished state.
    """
    await init_db()
    order: list[str] = []

    async def writer(tag: str, delay: float) -> None:
        async with write_transaction() as tx:
            await tx.execute(
                "INSERT INTO _meta(key, value) VALUES(?, ?)", (tag, "x")
            )
            order.append(f"{tag}-in")
            await asyncio.sleep(delay)
            order.append(f"{tag}-out")

    await asyncio.gather(writer("a", 0.05), writer("b", 0.0))

    # Each writer's statements must be contiguous — never interleaved.
    assert len(order) == 4
    assert order[0].endswith("-in") and order[1].endswith("-out")
    assert order[2].endswith("-in") and order[3].endswith("-out")
    # Both entries of one writer sit together, and the two writers are
    # distinct. An interleaved run would look like a-in, b-in, b-out,
    # a-out — i.e. the two "-in" entries adjacent.
    assert order[0][0] == order[1][0]
    assert order[2][0] == order[3][0]
    assert order[0][0] != order[2][0]


@pytest.mark.asyncio
async def test_a_failed_writer_does_not_discard_another_writers_work():
    """A rollback in one writer must not take the other writer's
    committed data with it."""
    await init_db()

    async def failing_writer() -> None:
        async with write_transaction() as tx:
            await tx.execute(
                "INSERT INTO _meta(key, value) VALUES(?, ?)", ("doomed", "x")
            )
            raise RuntimeError("boom")

    async def good_writer() -> None:
        async with write_transaction() as tx:
            await tx.execute(
                "INSERT INTO _meta(key, value) VALUES(?, ?)", ("kept", "y")
            )

    results = await asyncio.gather(failing_writer(), good_writer(), return_exceptions=True)
    assert isinstance(results[0], RuntimeError)

    assert await store.get_meta("kept") == "y"
    assert await store.get_meta("doomed") is None, (
        "the failed writer's row survived its rollback"
    )


@pytest.mark.asyncio
async def test_write_transaction_rolls_back_on_cancellation():
    """A cancelled write must not leave a partial row behind either."""
    await init_db()
    started = asyncio.Event()

    async def writer() -> None:
        async with write_transaction() as tx:
            await tx.execute(
                "INSERT INTO _meta(key, value) VALUES(?, ?)", ("cancelled", "x")
            )
            started.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(writer())
    await asyncio.wait_for(started.wait(), timeout=2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=5)

    assert await store.get_meta("cancelled") is None


@pytest.mark.asyncio
async def test_failed_search_migration_preserves_previous_index(monkeypatch, isolated_data_dir):
    await init_db()
    source = await store.create_source("S", "rss", "https://x")
    item_id = await store.insert_item_from_raw(source, _raw("https://ex/1", "Text"))
    await store.set_meta("schema_version", "2")
    await close_db()

    def fail_segmentation(value):
        raise RuntimeError("test backfill failure")

    with monkeypatch.context() as patch:
        patch.setattr("prism_sidecar.fts5.segment_cjk", fail_segmentation)
        with pytest.raises(RuntimeError, match="test backfill failure"):
            await init_db()

    with closing(sqlite3.connect(isolated_data_dir / "data.db")) as connection:
        rows = connection.execute(
            "SELECT i.id FROM items_fts JOIN items i ON i.rowid = items_fts.rowid "
            "WHERE items_fts MATCH 'Text'"
        ).fetchall()
    assert rows == [(item_id,)]
    await init_db()
    assert [item.id for item in await store.list_items(q="Text")] == [item_id]


@pytest.mark.asyncio
async def test_v6_history_survives_failure_counter_migration(isolated_data_dir):
    await init_db()
    await store.set_meta("schema_version", "6")
    await close_db()
    with closing(sqlite3.connect(isolated_data_dir / "data.db")) as db:
        for column in ("failed_fetch", "failed_insert", "failed_distill"):
            db.execute(f"ALTER TABLE sync_log DROP COLUMN {column}")
        db.execute(
            "INSERT INTO sync_log(started_at, error) VALUES ('2026-01-01T00:00:00Z', 'legacy')"
        )
        db.commit()
    await init_db()
    entry, = await store.list_sync_history(failures_only=True)
    assert entry.error == "legacy"
    assert entry.failed_fetch == entry.failed_insert == entry.failed_distill == 0
