"""Semantic-search vectors (v0.5) — sqlite-vec KNN over item embeddings."""

from __future__ import annotations

import struct
from typing import Any, Optional

from prism_sidecar.db import get_read_db, vec_available
from prism_sidecar.models import KnowledgeItem
from prism_sidecar.store._shared import _USER_TAGS_SELECT, _row_to_item
from prism_sidecar.store._tx import write_transaction


def _serialize_vec(vec: list[float]) -> bytes:
    """Pack a float vector into the little-endian float32 blob vec0 wants."""
    return struct.pack(f"<{len(vec)}f", *vec)


async def upsert_item_vector(item_id: str, vec: list[float]) -> bool:
    """Write the embedding if the vector table and its item still exist."""
    if not vec_available():
        return False
    blob = _serialize_vec(vec)
    # vec0 has no UPSERT; delete-then-insert keeps re-embeds idempotent.
    async with write_transaction() as tx:
        if await tx.execute_fetchall(
            "SELECT 1 FROM processing WHERE item_id=? AND stage='embed' AND state='cancelled'",
            (item_id,),
        ):
            return False
        await tx.execute("DELETE FROM items_vec WHERE item_id = ?", (item_id,))
        # The item may have been deleted while the embedding API was in flight.
        cur = await tx.execute(
            "INSERT INTO items_vec(item_id, embedding) "
            "SELECT ?, ? WHERE EXISTS (SELECT 1 FROM items WHERE id = ?)",
            (item_id, blob, item_id),
        )
        if cur.rowcount == 1:
            await tx.execute(
                "UPDATE processing SET state='done', error=NULL "
                "WHERE item_id=? AND stage='embed'", (item_id,),
            )
            return True
        return False


async def count_vectors() -> int:
    """How many items currently have an embedding indexed."""
    if not vec_available():
        return 0
    db = get_read_db()
    cur = await db.execute("SELECT COUNT(*) FROM items_vec")
    return int((await cur.fetchone())[0])


async def items_missing_vectors(limit: Optional[int] = None) -> list[tuple[str, str]]:
    """Distilled items with no embedding yet: (item_id, text_to_embed).

    Only distilled items are indexed — they have the Chinese title/summary
    that make good embedding text. The text prefers the distilled zh
    fields, falling back to the English originals.
    """
    if not vec_available():
        return []
    db = get_read_db()
    sql = (
        "SELECT id, "
        "TRIM(COALESCE(title_zh, title_en, '') || ' ' || "
        "COALESCE(summary_zh, summary_en, '')) AS text "
        "FROM items "
        "WHERE distilled_at IS NOT NULL "
        "AND id NOT IN (SELECT item_id FROM items_vec) "
        "ORDER BY published_at DESC"
    )
    if limit is not None:
        sql += " LIMIT ?"
        cur = await db.execute(sql, (int(limit),))
    else:
        cur = await db.execute(sql)
    return [(r[0], r[1]) for r in await cur.fetchall()]


async def count_items_missing_vectors() -> int:
    """How many distilled items still need an embedding."""
    if not vec_available():
        return 0
    db = get_read_db()
    cur = await db.execute(
        "SELECT COUNT(*) FROM items WHERE distilled_at IS NOT NULL "
        "AND id NOT IN (SELECT item_id FROM items_vec)"
    )
    return int((await cur.fetchone())[0])


async def semantic_search(
    query_vec: list[float],
    limit: int = 30,
    source_id: Optional[str] = None,
    status: Optional[str] = None,
    tag: Optional[str] = None,
    offset: int = 0,
) -> list[KnowledgeItem]:
    """Rank the matching items by L2 distance before taking a page."""
    if not vec_available():
        return []
    db = get_read_db()
    where = ["1 = 1"]
    args: list[Any] = [_serialize_vec(query_vec)]
    if source_id:
        where.append("i.source_id = ?")
        args.append(source_id)
    if status and status != "all":
        where.append("i.status = ?")
        args.append(status)
    if tag:
        where.append("i.id IN (SELECT item_id FROM item_tags WHERE tag = ?)")
        args.append(tag)
    # Compute distances only for eligible embeddings. vec0's global top-K
    # can omit every hit for a narrow filter, and equal distances need an
    # item ID tie-breaker so independent page requests agree on ordering.
    sql = f"""
        WITH nearest AS (
            SELECT i.id, vec_distance_l2(v.embedding, ?) AS distance
            FROM items i
            JOIN items_vec v ON v.item_id = i.id
            WHERE {' AND '.join(where)}
            ORDER BY distance, i.id
            LIMIT ? OFFSET ?
        )
        SELECT i.id, i.source_id, i.url, i.title_en, i.title_zh, i.summary_en,
               i.summary_zh, i.key_points_zh, i.tags_zh, i.author,
               i.published_at, i.fetched_at, i.distilled_at, i.status,
               i.content_type, i.duration_sec, i.metadata_json,
               {_USER_TAGS_SELECT},
               s.name AS source_name
        FROM nearest
        JOIN items i ON i.id = nearest.id
        JOIN sources s ON s.id = i.source_id
        ORDER BY nearest.distance, i.id
    """
    args.append(int(limit))
    args.append(max(int(offset), 0))
    cur = await db.execute(sql, tuple(args))
    rows = await cur.fetchall()
    items: list[KnowledgeItem] = []
    for row in rows:
        source_name = row[-1]
        user_tags = row[-2]
        item_row = row[:-2]
        items.append(_row_to_item(item_row, source_name=source_name, user_tags=user_tags))
    return items
