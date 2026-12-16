"""Distill pipeline.

`redistill_all_pending()` walks every `items` row with `distilled_at IS NULL`
and re-runs the distiller on it. Used by the Settings → "重蒸馏所有 pending"
button. Two reasons a row ends up pending:

  - the user had no key configured when the item was first fetched
  - the user's key expired / ran out / was revoked mid-distillation
  - a transient LLM error happened (network blip, rate limit, etc.)

If a key invalid error comes back mid-batch we stop the whole batch
immediately — there's no point hammering a dead key.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Optional

from prism_sidecar.db import get_read_db
from prism_sidecar.distillers.base import (
    DistilledItem,
    Distiller,
    DistillerKeyInvalid,
    DistillerNotConfigured,
)
from prism_sidecar.distillers.registry import get_distiller
from prism_sidecar.fetchers.base import RawItem
from prism_sidecar.progress import progress_store
from prism_sidecar.quality import PENDING_SQL
from prism_sidecar.settings import (
    is_provider_configured,
    load_active_provider,
)
from prism_sidecar.store import (
    get_item,
    get_item_content,
    get_source,
    update_item_distilled,
)

log = logging.getLogger(__name__)


@dataclass(slots=True)
class RedistillResult:
    started_pending: int = 0
    distilled: int = 0
    failed: int = 0
    key_invalid: bool = False
    error: Optional[str] = None
    # A small sample of the items that still failed, for surfacing in the UI.
    sample_failures: list[str] = field(default_factory=list)


async def count_pending_distill_items() -> int:
    db = get_read_db()
    async with db.execute(f"SELECT COUNT(*) FROM items WHERE {PENDING_SQL}") as cur:
        row = await cur.fetchone()
    return row[0]


async def list_pending_distill_ids(limit: int = -1) -> list[str]:
    """Return the oldest pending items, with an optional batch cap."""
    db = get_read_db()
    cur = await db.execute(
        f"SELECT id FROM items WHERE {PENDING_SQL} ORDER BY fetched_at, id LIMIT ?",
        (limit,),
    )
    rows = await cur.fetchall()
    return [r[0] for r in rows]


def _get_distiller() -> Distiller | None:
    """Build the active distiller from ``active_provider.json`` + env.

    Returns None if the active provider has no key in env (or for the
    keyless Ollama case, if we can't even build a base URL).
    """
    cfg = load_active_provider()
    provider = cfg["provider"]
    if not is_provider_configured(provider):
        return None
    try:
        return get_distiller(
            provider,
            model=cfg.get("model"),
            base_url=cfg.get("base_url"),
        )
    except Exception as exc:  # noqa: BLE001
        log.warning("[redistill] could not build distiller for %r: %s", provider, exc)
        return None


async def redistill_all_pending(
    distiller: Distiller | None = None,
    batch_limit: int = 1000,
) -> RedistillResult:
    """Re-run distillation on every pending item.

    `batch_limit` caps the run so a runaway backlog can't lock the
    sidecar for hours. Caller can re-invoke to do another pass.

    Returns stats describing what happened. Does NOT raise — caller's
    FastAPI route should map `key_invalid=True` to a 503-ish response.
    """
    result = RedistillResult()
    if distiller is None:
        distiller = _get_distiller()

    if distiller is None:
        result.error = "distiller_not_configured"
        return result

    pending_ids = await list_pending_distill_ids(limit=max(0, batch_limit))
    result.started_pending = len(pending_ids)

    for item_id in pending_ids:
        item = await get_item(item_id)
        if item is None or item.distilled_at is not None:
            # Someone distilled it between our list_pending_distill_ids()
            # call and now. Skip.
            continue

        # Rebuild the RawItem for re-prompting. Schema v6 persists the
        # raw fetched content (article body / subtitle markdown), so a
        # redistill sees the same text the original distillation did.
        # Pre-v6 rows have no stored content and fall back to the old
        # (lossy) summary/title reconstruction.
        raw_content = await get_item_content(item.id)
        raw = RawItem(
            url=item.url,
            title=item.title_en,
            content=raw_content or item.summary_en or item.title_en,
            published_at=item.published_at,
            author=item.author,
            metadata=item.metadata_json or {},
            content_type=item.content_type,
        )

        # Per-item progress signal for the inbox progress bar.
        # The source name is best-effort: a redistill doesn't iterate
        # by source, so we look it up per-item.
        item_source = await get_source(item.source_id) if item.source_id else None
        await progress_store.item_started(
            title=item.title_en,
            source=item_source.name if item_source else None,
        )

        try:
            distilled: DistilledItem = await distiller.distill(raw)
        except DistillerNotConfigured:
            result.error = "distiller_not_configured"
            await progress_store.item_failed()
            return result
        except DistillerKeyInvalid as exc:
            result.key_invalid = True
            result.error = f"key_invalid: {exc}"
            log.error("[redistill] API key invalid, aborting batch: %s", exc)
            await progress_store.item_failed()
            return result
        except Exception as exc:  # noqa: BLE001
            result.failed += 1
            if len(result.sample_failures) < 5:
                result.sample_failures.append(f"{item.url}: {exc!r}")
            log.warning("[redistill] failed for %s: %s", item.url, exc)
            await progress_store.item_failed()
            continue

        try:
            if not await update_item_distilled(item.id, distilled):
                result.failed += 1
                await progress_store.item_failed()
                continue
            # Keep the semantic index fresh (best-effort; no-op when the
            # MiniMax key / sqlite-vec aren't available).
            from prism_sidecar import search
            await search.embed_item(item.id)
            result.distilled += 1
            await progress_store.item_succeeded()
        except Exception as exc:  # noqa: BLE001
            result.failed += 1
            log.warning("[redistill] DB write failed for %s: %s", item.id, exc)
            if len(result.sample_failures) < 5:
                result.sample_failures.append(f"{item.id}: {exc!r}")
            await progress_store.item_failed()

    return result


__all__ = [
    "RedistillResult",
    "count_pending_distill_items",
    "list_pending_distill_ids",
    "redistill_all_pending",
]
