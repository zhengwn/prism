"""Sync pipeline.

`run_source_sync(source)` is the unit of work: it fetches the source,
deduplicates by `items.url`, inserts new raw rows, and (if a distiller is
configured) calls the LLM to fill in the bilingual fields. Since v0.5.x
it is split into two stages — `fetch_source_data` (network only, safe to
run concurrently across sources) and `process_fetched_source` (all DB
writes, strictly serial) — so a slow source's fetch no longer blocks the
others. See the "Two-stage source sync" comment below.

The orchestrator (`pipeline/orchestrator.py`) handles job tracking, the
bounded fetch concurrency, and the serial process phase.

First-sync behaviour: a source's *first* successful sync uses a wider
lookback window (INITIAL_FETCH_LOOKBACK_DAYS, default 30 days) so a fresh
install isn't sparse. After that, every sync uses FETCH_LOOKBACK_DAYS
(default 7 days) to keep daily runs light.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Optional

from prism_sidecar.config import (
    FETCH_LOOKBACK_DAYS,
    INITIAL_FETCH_LOOKBACK_DAYS,
)
from prism_sidecar.distillers.base import (
    DistilledItem,
    Distiller,
    DistillerKeyInvalid,
    DistillerNotConfigured,
)
from prism_sidecar.distillers.registry import get_distiller
from prism_sidecar.fetchers import registry
from prism_sidecar.fetchers.base import FetchError, RawItem
from prism_sidecar.models import Source, SourceKind
from prism_sidecar.progress import progress_store
from prism_sidecar.quality import skip_reason
from prism_sidecar.settings import (
    is_provider_configured,
    load_active_provider,
)
from prism_sidecar.store import (
    get_meta,
    insert_item_from_raw,
    item_exists_by_url,
    mark_source_error,
    mark_source_synced,
    set_meta,
    update_item_distilled,
)

log = logging.getLogger(__name__)


class SyncStats:
    """Return value of `run_source_sync`."""

    def __init__(self) -> None:
        self.fetched: int = 0
        self.new_items: int = 0
        self.distilled: int = 0
        self.failed_fetch: int = 0
        self.failed_insert: int = 0
        self.failed_distill: int = 0
        self.lookback_days: int = FETCH_LOOKBACK_DAYS
        self.error: Optional[str] = None
        self.key_invalid: bool = False

    def to_dict(self) -> dict:
        return {
            "fetched": self.fetched,
            "new_items": self.new_items,
            "distilled": self.distilled,
            "failed_fetch": self.failed_fetch,
            "failed_insert": self.failed_insert,
            "failed_distill": self.failed_distill,
            "lookback_days": self.lookback_days,
            "error": self.error,
            "key_invalid": self.key_invalid,
        }


def get_configured_distiller() -> Distiller | None:
    """Return a configured distiller, or None if API key missing.

    Reads the active provider from ``active_provider.json`` and asks
    the registry for the matching distiller class. The distiller is
    lazily constructed so unit tests / dev runs without a key can
    still hit the fetch + insert path.

    Note: the v0.1 ``is_distiller_configured()`` helper only checked
    the DeepSeek key. We now check the *active* provider's key, with
    a fallback to the old helper for any code paths that haven't been
    updated yet.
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
        log.warning("[sync] could not build distiller for %r: %s", provider, exc)
        return None


def _first_sync_done_key(source_id: str) -> str:
    return f"first_sync_done:{source_id}"


async def _lookback_for_source(source: Source) -> int:
    """Return the lookback window (days) to use for this source.

    Wider on the very first sync, normal afterwards.
    """
    if await get_meta(_first_sync_done_key(source.id)) is None:
        return INITIAL_FETCH_LOOKBACK_DAYS
    return FETCH_LOOKBACK_DAYS


async def _mark_first_sync_done(source: Source) -> None:
    await set_meta(_first_sync_done_key(source.id), datetime.now(timezone.utc).isoformat())


# ---- Failure cooldown (v0.2c) --------------------------------------------
#
# Stored in the meta table (same pattern as first_sync_done:*) so we
# don't need a db schema migration:
#   fail_streak:{source_id}  — consecutive whole-source fetch failures
#   retry_after:{source_id}  — ISO time before which the SCHEDULER
#                              should not retry (manual sync ignores it)

_COOLDOWN_CAP_HOURS = 24


def _fail_streak_key(source_id: str) -> str:
    return f"fail_streak:{source_id}"


def _retry_after_key(source_id: str) -> str:
    return f"retry_after:{source_id}"


async def get_fail_streak(source_id: str) -> int:
    raw = await get_meta(_fail_streak_key(source_id))
    try:
        return int(raw) if raw else 0
    except ValueError:
        return 0


async def record_sync_failure(source_id: str, *, retryable: bool = True) -> int:
    """Bump the failure streak and set the cooldown window.

    Cooldown: min(2**streak, 24) hours — 2h, 4h, 8h, 16h, 24h, 24h…
    Non-retryable errors (bad config, missing lib) jump straight to the
    24h cap: retrying every 2h won't fix a missing dependency.
    Returns the new streak.
    """
    streak = await get_fail_streak(source_id) + 1
    await set_meta(_fail_streak_key(source_id), str(streak))
    hours = _COOLDOWN_CAP_HOURS if not retryable else min(2 ** streak, _COOLDOWN_CAP_HOURS)
    until = datetime.now(timezone.utc) + timedelta(hours=hours)
    await set_meta(_retry_after_key(source_id), until.isoformat())
    log.info(
        "[sync] source %s failure streak=%d, cooldown until %s",
        source_id, streak, until.isoformat(),
    )
    return streak


async def record_sync_success(source_id: str) -> None:
    """Clear the failure streak + cooldown after a successful fetch."""
    if await get_fail_streak(source_id) > 0:
        await set_meta(_fail_streak_key(source_id), "0")
        await set_meta(_retry_after_key(source_id), "")


async def source_in_cooldown(source_id: str) -> bool:
    """True if the scheduler should skip this source right now."""
    if await get_fail_streak(source_id) <= 0:
        return False
    raw = await get_meta(_retry_after_key(source_id))
    if not raw:
        return False
    try:
        until = datetime.fromisoformat(raw)
    except ValueError:
        return False
    return datetime.now(timezone.utc) < until


async def source_retry_due(source_id: str) -> bool:
    """True if this source failed before AND its cooldown has expired.

    This is the hourly retry job's selection predicate — it only picks
    sources that are known-broken and due for another attempt.
    """
    if await get_fail_streak(source_id) <= 0:
        return False
    return not await source_in_cooldown(source_id)


# ---- Two-stage source sync (v0.5.x) ---------------------------------------
#
# `run_source_sync` used to be one blob: fetch + insert + distill. It is
# now split so the orchestrator can overlap the network-bound fetch stage
# across sources (bounded by config.SYNC_FETCH_CONCURRENCY) while keeping
# the DB-write + distill stage strictly serial:
#
#   * fetch_source_data()      — stage 1, network only, NO DB WRITES.
#                                Safe to run concurrently across sources
#                                (per-host politeness is already enforced
#                                by the v0.2c HostThrottle inside the
#                                fetchers). Its only DB access is the
#                                read-only first-sync lookback flag.
#   * process_fetched_source() — stage 2, everything that writes: dedupe,
#                                insert, distill, FTS/embedding upkeep,
#                                cooldown bookkeeping. Runs serially so
#                                the job reports one source's progress
#                                and provider result at a time.
#
# `run_source_sync` composes the two stages and keeps its original
# contract, so single-source callers and the existing tests are
# unaffected.


@dataclass(slots=True)
class FetchOutcome:
    """What the fetch stage produced for one source.

    Exactly one of three shapes:
      * success           — `raw_items` set, both errors None
      * whole-source fail — `fetch_error` set (v0.2c contract), with any
                            salvaged `partial_items` in `raw_items`
      * fetcher bug       — `unexpected_error` set (non-FetchError raise);
                            the process stage records it and bumps the
                            failure streak, same as the old inline code
    """

    lookback_days: int
    raw_items: list[RawItem] = field(default_factory=list)
    fetch_error: FetchError | None = None
    unexpected_error: Exception | None = None


async def fetch_source_data(source: Source) -> FetchOutcome:
    """Stage 1: the network fetch for one source. Never raises, never
    writes to the DB — errors travel inside the returned FetchOutcome so
    the (serial) process stage can do the bookkeeping."""
    lookback = await _lookback_for_source(source)
    try:
        # First-time SDK imports must not block the local HTTP event loop.
        if source.kind in (SourceKind.bilibili, SourceKind.youtube):
            fetcher = await asyncio.to_thread(registry.get_fetcher, source)
        else:
            fetcher = registry.get_fetcher(source)
        raw_items: list[RawItem] = await fetcher.fetch(source, lookback_days=lookback)
    except FetchError as exc:
        # Whole-source failure (v0.2c contract). Salvage whatever the
        # fetcher built before dying — the insert/distill loop in the
        # process stage still runs over the partials; the error is
        # recorded at the end.
        log.error("[sync] %s (%s) fetch failed: %s", source.name, source.id, exc)
        return FetchOutcome(lookback, list(exc.partial_items), fetch_error=exc)
    except Exception as exc:  # noqa: BLE001
        # Not a FetchError → fetcher bug (e.g. the lookback_days
        # signature regression). Same accounting, louder log.
        log.exception("[sync] %s (%s) fetch raised unexpectedly", source.name, source.id)
        return FetchOutcome(lookback, [], unexpected_error=exc)
    return FetchOutcome(lookback, raw_items)


async def process_fetched_source(
    source: Source,
    outcome: FetchOutcome,
    distiller: Distiller | None,
    *, enqueue: bool = False,
) -> SyncStats:
    """Stage 2: dedupe + insert + distill + source/cooldown bookkeeping.

    All DB writes live here. The orchestrator processes one source at a
    time and carries the distiller state between them.
    """
    stats = SyncStats()
    stats.lookback_days = outcome.lookback_days
    if outcome.unexpected_error is not None:
        exc = outcome.unexpected_error
        stats.failed_fetch = 1
        stats.error = f"fetch: {exc!r}"
        await mark_source_error(source.id, str(exc))
        await record_sync_failure(source.id)
        return stats

    fetch_error: FetchError | None = outcome.fetch_error
    raw_items: list[RawItem] = outcome.raw_items

    stats.fetched = len(raw_items)

    insert_reason = distill_reason = ""
    immediate_webhook_ids: list[str] = []
    for raw in raw_items:
        try:
            existing = await item_exists_by_url(raw.url)
            if existing:
                continue

            if enqueue:
                item_id = await insert_item_from_raw(source, raw, enqueue=True)
            else:
                item_id = await insert_item_from_raw(source, raw)
        except Exception as exc:  # noqa: BLE001
            stats.failed_insert += 1
            insert_reason = insert_reason or type(exc).__name__
            log.exception("[sync] failed to store %s", raw.url)
            continue

        stats.new_items += 1
        skipped = skip_reason(raw.title, raw.content or "")
        # Queued items notify on completion. A skipped item never enters that queue.
        if not enqueue or skipped:
            immediate_webhook_ids.append(item_id)

        if distiller is not None and not skipped:
            # Per-item progress signal so the inbox progress bar
            # can show "正在蒸馏: <title>". This is the only
            # place in the sync pipeline that touches the
            # progress store — orchestrators in app.py are
            # responsible for the begin_run / end_run framing.
            await progress_store.item_started(
                title=raw.title,
                source=source.name,
            )
            try:
                distilled: DistilledItem = await distiller.distill(raw)
                if not await update_item_distilled(item_id, distilled):
                    stats.failed_distill += 1
                    distill_reason = distill_reason or "update_failed"
                    await progress_store.item_failed()
                    continue
                # Best-effort semantic-index update (no-op when
                # embeddings / sqlite-vec aren't available).
                from prism_sidecar import search
                await search.embed_item(item_id)
                stats.distilled += 1
                await progress_store.item_succeeded()
            except DistillerNotConfigured:
                stats.failed_distill += 1
                distill_reason = "not_configured"
                # No key — stop trying for the rest of this run.
                # Close the progress slot item_started opened, or
                # the SSE stream keeps this item as in-flight
                # (currentTitle hangs, counters stop adding up).
                await progress_store.item_failed()
                distiller = None
            except DistillerKeyInvalid as exc:
                # Key is dead — stop DISTILLING (don't burn what
                # little credit may remain) but KEEP INSERTING the
                # remaining raw items. The old `break` here threw
                # away every raw item after the failure point:
                # they'd only reappear on a later sync if they
                # were still inside the (now narrow, first-sync-
                # window-already-consumed) lookback. Inserted-but-
                # pending rows are recoverable via redistill.
                stats.failed_distill += 1
                stats.key_invalid = True
                stats.error = "key_invalid"
                # Same progress closure as DistillerNotConfigured
                # above — the started item must resolve.
                await progress_store.item_failed()
                log.error(
                    "[sync] %s: API key invalid, disabling distillation "
                    "for the rest of this run: %s",
                    source.name, exc,
                )
                distiller = None
            except Exception as exc:  # noqa: BLE001
                stats.failed_distill += 1
                distill_reason = distill_reason or type(exc).__name__
                await progress_store.item_failed()
                log.warning(
                    "[sync] distill failed for %s: %s", raw.url, exc,
                )

    # Keep one diagnostic per stage. Do not persist raw provider exceptions
    # (they can contain request bodies or credentials).
    errors = []
    if fetch_error is not None:
        stats.failed_fetch = 1
        errors.append(f"fetch: {fetch_error}")
    if stats.failed_insert:
        errors.append(f"insert: {insert_reason}")
    if stats.failed_distill:
        errors.append(stats.error or f"distill: {distill_reason}")
    stats.error = "; ".join(errors) or None

    if stats.failed_fetch or stats.failed_insert:
        # Retry the same window. Previously committed rows are deduped by URL.
        await mark_source_error(source.id, stats.error or "sync")
        await record_sync_failure(
            source.id, retryable=fetch_error is None or fetch_error.retryable
        )
    else:
        # A pending distillation can be retried locally without re-fetching.
        now_iso = datetime.now(timezone.utc).isoformat()
        await mark_source_synced(source.id, now_iso, last_error=stats.error)
        await _mark_first_sync_done(source)
        await record_sync_success(source.id)

    # Dispatch committed items even on partial failure: retries skip their URLs.
    # dispatch_for_items never raises, and it's a no-op (one cheap query)
    # when no webhooks are registered. Imported lazily to keep the sync
    # module's import graph free of httpx at load time.
    if immediate_webhook_ids:
        from prism_sidecar import webhooks

        await webhooks.dispatch_for_items(immediate_webhook_ids)

    log.info(
        "[sync] %s: fetched=%d new=%d distilled=%d failed_distill=%d lookback=%dd",
        source.name, stats.fetched, stats.new_items, stats.distilled,
        stats.failed_distill, stats.lookback_days,
    )
    return stats


async def run_source_sync(source: Source, distiller: Distiller | None = None) -> SyncStats:
    """Fetch + dedupe + insert + distill for a single source.

    Composes the two stages (fetch_source_data → process_fetched_source)
    back into the original single-call contract: errors at the fetch
    level are captured into the stats object and `sources.last_error` so
    the caller (job orchestrator) can continue with the next source. We
    never raise.
    """
    stats = SyncStats()
    if not source.enabled:
        stats.error = "source disabled"
        return stats

    distiller = distiller if distiller is not None else get_configured_distiller()
    outcome = await fetch_source_data(source)
    return await process_fetched_source(source, outcome, distiller)


__all__ = [
    "run_source_sync",
    "fetch_source_data",
    "process_fetched_source",
    "FetchOutcome",
    "SyncStats",
    "get_fail_streak",
    "record_sync_failure",
    "record_sync_success",
    "source_in_cooldown",
    "source_retry_due",
]
