"""FastAPI app — Prism sidecar (v0.2a).

Major changes from v0.1:
- SQLite-backed via `prism_sidecar.store`
- Real /api/sync that runs the fetch + distill pipeline
- New endpoints: PATCH /api/sources/{id}, /api/sync/{id}, /api/sync/{job_id},
  /api/sync/history
- APScheduler kicks off a daily 9 AM Asia/Shanghai sync
- Lifespan: opens the DB, seeds default sources, starts scheduler,
  shuts everything down cleanly on exit
"""

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import sqlite3
import sys
import time
from contextlib import asynccontextmanager
from datetime import date
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from starlette.middleware.trustedhost import TrustedHostMiddleware

from prism_sidecar import (
    __version__,
    _http,
    agents,
    backups,
    events,
    notes,
    privacy,
    qa,
    revisions,
    scheduler,
    search,
    settings,
    store,
    units,
)
from prism_sidecar.config import (
    BIND_HOST,
    BIND_PORT,
    DAILY_SYNC_ENABLED,
    DAILY_SYNC_HOUR,
    DAILY_SYNC_TZ,
    PRISM_DB_PATH,
    SHUTDOWN_GRACE_SEC,
)
from prism_sidecar.data.fixtures import SEED_SOURCES
from prism_sidecar.db import close_db, init_db
from prism_sidecar.distillers.registry import get_distiller as _registry_get_distiller
from prism_sidecar.embeddings import EmbeddingError, EmbeddingsUnavailable
from prism_sidecar.models import (
    HealthInfo,
    ItemStatusPatch,
    ItemTagCreate,
    KnowledgeItem,
    RedistillResponse,
    Source,
    SourceCreate,
    SourcePatch,
    SyncLogEntry,
    SyncResult,
    TagCount,
)
from prism_sidecar.pipeline import orchestrator
from prism_sidecar.pipeline.distill import count_pending_distill_items
from prism_sidecar.pipeline.processing import Control, Processor, RetryTask, Status, reserve_call, retry_tasks
from prism_sidecar.pipeline.processing import now as processing_now
from prism_sidecar.progress import progress_store
from prism_sidecar.quality import classify
from prism_sidecar.store._tx import write_transaction

# ---- Logging -------------------------------------------------------------

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    stream=sys.stderr,
)
log = logging.getLogger("prism-sidecar")
_MAX_SQLITE_INTEGER = (1 << 63) - 1


# ---- Sync-job orchestration ----------------------------------------------
#
# The concurrency control (in-flight/cancelled job tracking) and the
# actual "run the pipeline across N sources, track progress, handle
# cancel" logic used to live inline here. It moved to
# `pipeline/orchestrator.py` — this file grew past 900 lines mixing
# route handlers with that orchestration, and the split mirrors the
# existing `pipeline/distill.py` pattern for the redistill batch logic.
#
# `_inflight_jobs` is re-exported here (not a copy — the same `set`
# object) because `tests/test_api.py` asserts on `app._inflight_jobs`
# directly. New code should prefer `orchestrator.inflight_jobs`.
# (The run_*_background re-exports that used to sit next to it were for
# scheduler.py's late import; since v0.5.x scheduler imports them from
# `pipeline.orchestrator` at module top — no cycle — so they're gone.)
_inflight_jobs = orchestrator.inflight_jobs

# Cached reference to the most recently built distiller. The pipeline
# builds a fresh distiller per job (so config changes between jobs are
# picked up), but the /api/settings/llm endpoint can hot-swap this
# reference for callers that want to test the change immediately.
#
# NOTE: the hot-swap is best-effort — a "may help for quick UI feedback"
# nicety, not a guarantee. The reliable way to apply a provider change is
# to restart the sidecar so it re-reads its env. Since v0.2c that is a
# first-class user action (`sidecar::restart_sidecar`, surfaced as the
# "Apply & Restart Sidecar" button in Settings), so this is no longer a
# TODO — it's the documented division of labour.
_current_distiller: object | None = None

# ---- Lifespan ------------------------------------------------------------

@asynccontextmanager
async def lifespan(app: FastAPI):
    log.info("[prism-sidecar] v%s starting up", __version__)
    log.info("[prism-sidecar] db: %s", PRISM_DB_PATH)

    # Read the active provider config (or create the default file).
    active = settings.write_default_if_missing()
    log.info(
        "[prism-sidecar] active LLM provider: %s (model=%s, base_url=%s)",
        active["provider"],
        active.get("model"),
        settings.resolve_base_url(active["provider"], active.get("base_url"))
        or "<provider default>",
    )
    log.info(
        "[prism-sidecar] distiller: %s",
        "configured" if settings.is_provider_configured(active["provider"])
        else f"NOT configured ({active['provider']} env key missing)",
    )

    await init_db()
    app.state.processor = Processor()
    try:
        # A killed sidecar can leave a running row that would block later jobs.
        await store.fail_orphan_running_jobs()
        await store.ensure_default_sources(SEED_SOURCES)

        if DAILY_SYNC_ENABLED:
            scheduler.start_scheduler()
        else:
            log.info("[prism-sidecar] daily sync disabled via env")

        await app.state.processor.start()
        orchestrator.is_app_ready = True
        log.info(
            "[prism-sidecar] ready on http://%s:%d (daily_sync=%02d:00 %s)",
            BIND_HOST,
            BIND_PORT,
            DAILY_SYNC_HOUR,
            DAILY_SYNC_TZ,
        )
        yield
    finally:
        orchestrator.is_app_ready = False
        log.info("[prism-sidecar] shutting down")
        try:
            # Once unready, scheduler ticks skip starting jobs. Drain any
            # registration already underway before stopping the scheduler.
            await orchestrator.drain_inflight(SHUTDOWN_GRACE_SEC)
        finally:
            scheduler.shutdown_scheduler()
            await app.state.processor.stop()
            await close_db()
            await _http.aclose_current()


# ---- App -----------------------------------------------------------------

app = FastAPI(
    title="Prism Sidecar",
    version=__version__,
    description="AI news & knowledge distillation sidecar",
    lifespan=lifespan,
)

WEB_ORIGINS = (
    "http://localhost:1420",
    "http://127.0.0.1:1420",
    "tauri://localhost",
    "http://tauri.localhost",
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=WEB_ORIGINS,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["Content-Type", "X-Prism-Token"],
)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"], www_redirect=False)


def _token_matches(supplied: str, expected: str) -> bool:
    """Constant-time comparison of a supplied token against the expected one.

    `hmac.compare_digest` raises `TypeError` when either argument is a
    `str` containing non-ASCII characters (a CPython restriction:
    "comparing strings with non-ASCII characters is not supported").
    The middleware used to call it directly, so an unauthenticated
    request carrying a non-ASCII token (`X-Prism-Token: ü`, or
    `?token=%C3%BC`) raised an unhandled TypeError and came back as a
    **500 with a stack trace in the log** — the auth path could be
    crashed at will by anyone who could reach the loopback port.

    Encoding to bytes first makes the comparison total: any str is
    encodable (modulo lone surrogates, which we treat as a mismatch),
    so a garbage token is a plain 401 like any other bad token.

    The comparison stays constant-time — `compare_digest` on bytes does
    not leak the expected value through timing, and both sides are
    fixed-length base64url tokens in the normal case.
    """
    try:
        return hmac.compare_digest(
            supplied.encode("utf-8"), expected.encode("utf-8")
        )
    except (UnicodeError, AttributeError, TypeError):
        return False


@app.middleware("http")
async def _require_api_token(request: Request, call_next):
    """Loopback auth (v0.5.x).

    CORS only protects against *browsers* — any local process could
    otherwise create/delete sources or register a data-exfiltrating
    webhook on 127.0.0.1:8765. When the Tauri shell spawns us it
    injects a per-app-run random token as PRISM_API_TOKEN (see
    sidecar.rs) and sends it back on every request; we require it here.

    Details:
      * Token read from env PER REQUEST (cheap dict lookup) so tests
        can monkeypatch os.environ and dev runs (`uv run`, no env set)
        keep the check off entirely.
      * Accepted as the `X-Prism-Token` header, or `?token=` for the
        SSE endpoint — EventSource cannot set custom headers.
      * OPTIONS passes through: CORS preflights never carry custom
        headers, and this middleware wraps the CORSMiddleware (added
        above = inner), so it sees the preflight first.
      * /health stays open: counts + version only, and keeping it
        token-free preserves curl-level debuggability.
    """
    # CORS alone only controls response access. Reject untrusted browser
    # origins before a handler can mutate data, including in unkeyed dev mode.
    origins = request.headers.getlist("origin")
    if origins and (len(origins) != 1 or origins[0] not in WEB_ORIGINS):
        return JSONResponse({"detail": "origin not allowed"}, status_code=403)
    if len(request.headers.getlist("host")) != 1:
        return JSONResponse({"detail": "invalid host"}, status_code=400)
    token = os.environ.get("PRISM_API_TOKEN")
    if not token or request.method == "OPTIONS" or request.url.path == "/health":
        return await call_next(request)
    if len(request.headers.getlist("x-prism-token")) > 1:
        return JSONResponse({"detail": "ambiguous API token"}, status_code=401)
    supplied = request.headers.get("x-prism-token")
    if not supplied and request.url.path == "/api/distill/status/stream":
        supplied = request.query_params.get("token")
    if not supplied or not _token_matches(supplied, token):
        return JSONResponse(
            {"detail": "missing or invalid API token"}, status_code=401
        )
    return await call_next(request)


# ---- Health --------------------------------------------------------------

@app.get("/health", response_model=HealthInfo, response_model_by_alias=True)
async def health() -> HealthInfo:
    snap = await store.health_snapshot()
    return HealthInfo(**snap)


# ---- Sources -------------------------------------------------------------

@app.get("/api/sources", response_model=list[Source], response_model_by_alias=True)
async def list_sources() -> list[Source]:
    return await store.list_sources()


@app.get("/api/sources/{source_id}", response_model=Source, response_model_by_alias=True)
async def get_source(source_id: str) -> Source:
    s = await store.get_source(source_id)
    if not s:
        raise HTTPException(404, f"source {source_id} not found")
    return s


@app.post("/api/sources", response_model=Source, response_model_by_alias=True)
async def create_source(payload: SourceCreate) -> Source:
    return await store.create_source(
        name=payload.name,
        kind=payload.kind.value,
        url=payload.url,
        enabled=payload.enabled,
        config_json=payload.config_json,
    )


@app.patch("/api/sources/{source_id}", response_model=Source, response_model_by_alias=True)
async def patch_source(source_id: str, payload: SourcePatch) -> Source:
    updated = await store.patch_source(
        source_id,
        name=payload.name,
        url=payload.url,
        enabled=payload.enabled,
        config_json=payload.config_json,
    )
    if updated is None:
        raise HTTPException(404, f"source {source_id} not found")
    return updated


@app.delete("/api/sources/{source_id}")
async def delete_source(source_id: str) -> dict:
    ok = await store.delete_source(source_id)
    if not ok:
        raise HTTPException(404, f"source {source_id} not found")
    return {"ok": True}


def require_desktop() -> None:
    # The middleware verifies X-Prism-Token. Do not offer grant administration
    # or human review on an unauthenticated development server.
    if not os.environ.get("PRISM_API_TOKEN"):
        raise HTTPException(403, "authenticated desktop required")


@app.get("/api/agents", dependencies=[Depends(require_desktop)])
async def agent_access() -> agents.Access:
    return await agents.access()


@app.post("/api/agents", status_code=201, dependencies=[Depends(require_desktop)])
async def issue_grant(payload: agents.GrantRequest, response: Response) -> agents.Issued:
    response.headers["Cache-Control"] = "no-store"
    return await agents.issue(payload)


@app.delete("/api/agents/{grant_id}", dependencies=[Depends(require_desktop)])
async def revoke_grant(grant_id: str) -> dict:
    await agents.revoke(grant_id)
    return {"ok": True}


@app.get("/api/agent-records", dependencies=[Depends(require_desktop)])
async def agent_records(state: agents.State = "accepted", q: str = Query("", max_length=500),
                        offset: int = Query(0, ge=0), limit: int = Query(30, ge=1, le=100)) -> list[agents.DesktopRecord]:
    return await agents.listing(state, q.strip(), offset, limit)


@app.post("/api/agent-records/{record_id}/{action}", dependencies=[Depends(require_desktop)])
async def review_agent_record(record_id: str, action: Literal["accept", "reject", "confirm"],
                              revision: int = Query(1, ge=1)) -> agents.Submission:
    return await agents.review(record_id, action, revision)


@app.get("/api/agent-records/{record_id}/history", dependencies=[Depends(require_desktop)])
async def agent_history(record_id: str) -> revisions.Details:
    return await revisions.details(record_id)


@app.put("/api/agent-records/{record_id}", dependencies=[Depends(require_desktop)])
async def edit_agent_record(record_id: str, payload: revisions.Change) -> agents.Submission:
    return await revisions.edit(record_id, payload)


@app.post("/api/agent-proposals/{proposal_id}/{action}", dependencies=[Depends(require_desktop)])
async def decide_proposal(proposal_id: str, action: Literal["accept", "reject"]) -> revisions.Proposal:
    return await revisions.decide(proposal_id, action)


@app.get("/api/notes")
async def list_notes(q: str = Query("", max_length=500), limit: int = Query(40, ge=1, le=100),
                     offset: int = Query(0, ge=0)) -> list[notes.Note]:
    return await notes.listing(q.strip(), limit, offset)


@app.post("/api/notes", status_code=201)
async def create_note(payload: notes.NoteDraft) -> notes.Note:
    return await notes.save(payload)


@app.get("/api/notes/{note_id}/history")
async def note_history(note_id: str) -> list[notes.Note]:
    return await notes.history(note_id)


@app.put("/api/notes/{note_id}")
async def edit_note(note_id: str, payload: notes.NoteEdit) -> notes.Note:
    return await notes.save(payload, note_id, payload.revision)


@app.post("/api/notes/{note_id}/restore/{target}")
async def restore_note(note_id: str, target: int, revision: int = Query(ge=1)) -> notes.Note:
    return await notes.save(key=note_id, revision=revision, target=target)


@app.get("/api/units")
async def list_units(
    q: str = Query("", max_length=500), kind: units.Kind | None = None,
    state: units.State | None = None, item_id: str | None = None,
    problem: str | None = Query(None, max_length=1000),
    limit: int = Query(40, ge=1, le=100), offset: int = Query(0, ge=0),
) -> list[units.KnowledgeUnit]:
    return await units.listing(q, kind, state, item_id, limit, offset, problem)


@app.get("/api/units/problems")
async def list_unit_problems() -> list[units.ProblemSummary]:
    return await units.problems()


@app.get("/api/units/{unit_id}/review")
async def review_unit(unit_id: str, revision: int = Query(ge=1)) -> units.Review:
    return await units.review(unit_id, revision)


@app.post("/api/units/{unit_id}/links", status_code=201)
async def link_units(unit_id: str, request: units.LinkRequest) -> units.Link:
    return await units.connect(unit_id, request)


@app.delete("/api/units/{unit_id}/links/{link_id}")
async def unlink_units(unit_id: str, link_id: str) -> dict:
    await units.disconnect(unit_id, link_id)
    return {"ok": True}


@app.post("/api/units/{unit_id}/restore/{target}")
async def restore_unit(unit_id: str, target: int, revision: int = Query(ge=1)) -> units.KnowledgeUnit:
    return await units.restore(unit_id, target, revision)


@app.post("/api/units", status_code=201)
async def create_unit(payload: units.Draft) -> units.KnowledgeUnit:
    return await units.save(payload)


@app.put("/api/units/{unit_id}")
async def edit_unit(unit_id: str, payload: units.Edit) -> units.KnowledgeUnit:
    return await units.save(payload, unit_id)


@app.delete("/api/units/{unit_id}")
async def delete_unit(unit_id: str, revision: int = Query(ge=1)) -> dict:
    await units.delete(unit_id, revision)
    return {"ok": True}


# ---- Items ---------------------------------------------------------------

@app.get("/api/items", response_model=list[KnowledgeItem], response_model_by_alias=True)
async def list_items(
    source_id: str | None = None,
    status: str | None = None,
    q: str | None = None,
    tag: str | None = None,
    limit: int = Query(50, ge=1, le=200),
    offset: int = Query(0, ge=0, le=_MAX_SQLITE_INTEGER),
) -> list[KnowledgeItem]:
    return await store.list_items(
        source_id=source_id, status=status, q=q, tag=tag, limit=limit, offset=offset,
    )


@app.get("/api/items/{item_id}", response_model=KnowledgeItem, response_model_by_alias=True)
async def get_item(item_id: str) -> KnowledgeItem:
    it = await store.get_item(item_id)
    if not it:
        raise HTTPException(404, f"item {item_id} not found")
    it.content = await store.get_item_content(item_id)
    # Reconstruct quotes from the actual snapshot. Never include the raw
    # passage in the list, a webhook or a second copy in metadata.
    review = classify(it.title_en, it.content or "")
    if it.review is None:
        # Older articles were not subject to admission checks.
        review.skipped = False
        review.reason = None
        it.review = review
    else:
        it.review.excerpt = review.excerpt
    return it


@app.patch(
    "/api/items/{item_id}",
    response_model=KnowledgeItem,
    response_model_by_alias=True,
)
async def patch_item_status(item_id: str, payload: ItemStatusPatch) -> KnowledgeItem:
    """Set an item's status (unread / read / starred / archived).

    This is the write path behind the inbox's status filters — the
    filters (and the `ItemStatusPatch` model) existed since v0.1 but
    there was no endpoint to actually change a status, so `starred` /
    `archived` were permanently empty.
    """
    updated = await store.update_item_status(item_id, payload.status)
    if not updated:
        raise HTTPException(404, f"item {item_id} not found")
    return updated


# ---- Tags (v0.5) ---------------------------------------------------------

@app.get("/api/tags", response_model=list[TagCount], response_model_by_alias=True)
async def list_tags() -> list[TagCount]:
    """Every user tag with its item count — powers the inbox tag filter."""
    return await store.list_user_tags()


@app.post(
    "/api/items/{item_id}/tags",
    response_model=KnowledgeItem,
    response_model_by_alias=True,
)
async def add_item_tag(item_id: str, payload: ItemTagCreate) -> KnowledgeItem:
    """Attach a user tag to an item. Idempotent; 400 on an invalid tag."""
    try:
        updated = await store.add_item_tag(item_id, payload.tag)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    if not updated:
        raise HTTPException(404, f"item {item_id} not found")
    return updated


@app.delete(
    "/api/items/{item_id}/tags/{tag:path}",
    response_model=KnowledgeItem,
    response_model_by_alias=True,
)
@app.delete(
    "/api/items/{item_id}/tags",
    response_model=KnowledgeItem,
    response_model_by_alias=True,
)
async def remove_item_tag(item_id: str, tag: str) -> KnowledgeItem:
    """Remove a user tag from an item. Idempotent."""
    updated = await store.remove_item_tag(item_id, tag)
    if not updated:
        raise HTTPException(404, f"item {item_id} not found")
    return updated


# ---- Semantic search (v0.5) ----------------------------------------------

@app.get("/api/search/status")
async def search_status() -> dict:
    """Whether semantic search is available + how much is indexed/pending."""
    result = await search.search_status()
    if not (await privacy.read()).vectors:
        result["available"] = False
    return result


@app.post("/api/search/reindex")
async def search_reindex(batch_limit: int = Query(500, ge=1, le=1000)) -> dict:
    if not search.available() or not (await privacy.read()).vectors:
        return {"available": False, "queued": 0, "indexed": 0, "failed": 0, "remaining": 0}
    count, _ = await app.state.processor.enqueue_missing("embed", batch_limit)
    return {"available": True, "queued": count, "indexed": 0, "failed": 0,
            "remaining": await store.count_items_missing_vectors()}


@app.get(
    "/api/search/semantic",
    response_model=list[KnowledgeItem],
    response_model_by_alias=True,
)
async def search_semantic(
    q: str,
    limit: int = Query(30, ge=1, le=200),
    source_id: str | None = None,
    status: str | None = None,
    tag: str | None = None,
    offset: int = Query(0, ge=0, le=_MAX_SQLITE_INTEGER),
) -> list[KnowledgeItem]:
    """Nearest items to the query by embedding similarity. Empty when
    semantic search is unavailable — the client falls back to FTS.

    `tag` is accepted here so the semantic path applies the SAME filter
    set as `GET /api/items` (source + status + tag). It used to be
    missing: the inbox sent its tag filter to the FTS endpoint but the
    semantic endpoint dropped it, so switching to semantic mode silently
    widened the result set while the tag chip still looked selected.

    `offset` mirrors `GET /api/items` so both search modes page the same
    way.
    """
    if not (await privacy.read()).vectors:
        return []
    if q.strip() and search.available():
        async with write_transaction() as tx:
            if not await reserve_call(tx):
                raise HTTPException(429, "daily model limit reached")
    try:
        return await search.semantic_search(
            q, limit=limit, source_id=source_id, status=status, tag=tag, offset=offset
        )
    except (EmbeddingError, EmbeddingsUnavailable) as exc:
        log.warning("[search] query embedding failed: %s", exc)
        raise HTTPException(503, "semantic search is temporarily unavailable") from exc


# ---- Sync ----------------------------------------------------------------

@app.get(
    "/api/sync/history",
    response_model=list[SyncLogEntry],
    response_model_by_alias=True,
)
async def sync_history(
    limit: int = Query(10, ge=1, le=200),
    source_id: str | None = Query(None, alias="sourceId"),
    failures_only: bool = Query(False, alias="failuresOnly"),
) -> list[SyncLogEntry]:
    return await store.list_sync_history(
        limit=limit, source_id=source_id, failures_only=failures_only
    )


@app.get(
    "/api/sync/jobs",
    response_model=list[SyncResult],
    response_model_by_alias=True,
)
async def sync_jobs(limit: int = Query(10, ge=1, le=100)) -> list[SyncResult]:
    """Recent sync runs (aggregated per job). The frontend polls this to
    notify on new items from background/scheduled syncs. Declared before the
    `/api/sync/{job_id}` route so `jobs` isn't captured as a job id."""
    return await store.list_recent_jobs(limit=limit)


@app.post(
    "/api/sync",
    response_model=SyncResult,
    response_model_by_alias=True,
)
async def trigger_sync() -> SyncResult:
    """Run the full pipeline over all enabled sources.

    v0.2b+: returns immediately with status=running; the pipeline runs
    as a background task. Poll GET /api/sync/{job_id} for the result.
    Concurrent calls return 409.
    """
    return await orchestrator.start_sync(source_id=None)


@app.post(
    "/api/sync/{source_id}",
    response_model=SyncResult,
    response_model_by_alias=True,
)
async def trigger_source_sync(source_id: str) -> SyncResult:
    """Run the pipeline for a single source."""
    return await orchestrator.start_sync(source_id=source_id)


@app.get(
    "/api/sync/{job_id}",
    response_model=SyncResult,
    response_model_by_alias=True,
)
async def get_sync_job(job_id: str) -> SyncResult:
    job = await store.get_job(job_id)
    if not job:
        raise HTTPException(404, f"job {job_id} not found")
    return job


# v0.2b+: cancel an in-flight sync. The endpoint is a POST (not
# DELETE) because cancellation is an action that mutates
# server-side state — the cancel flag stays set until the
# pipeline consumes it, even though the response is immediate.
# 404 if the job doesn't exist; 409 if it's already finished
# (cancelling a "done" job is a no-op the user shouldn't see
# as success — tell them why so they don't think the button
# is broken).
@app.post(
    "/api/sync/{job_id}/cancel",
    response_model_by_alias=True,
)
async def cancel_sync_job(job_id: str) -> dict:
    if job_id not in _inflight_jobs:
        # Either unknown or already done. Distinguish by hitting
        # the store so the user gets a useful error.
        job = await store.get_job(job_id)
        if not job:
            raise HTTPException(404, f"job {job_id} not found")
        raise HTTPException(
            409,
            f"job {job_id} is already {job.status.value}; nothing to cancel",
        )
    orchestrator.cancelled_jobs.add(job_id)
    log.info("[sync-cancel] user cancelled job=%s", job_id)
    return {"jobId": job_id, "cancelled": True}


# ---- Distill -------------------------------------------------------------

@app.get("/api/distill/pending-count", response_model_by_alias=True)
async def pending_distill_count() -> dict:
    """How many items are waiting to be distilled. Cheap (count only)."""
    return {"pending": await count_pending_distill_items()}


@app.get("/api/distill/status")
async def distill_status() -> dict:
    """One-shot snapshot of the current distill run.

    Returns the same shape as the SSE stream's per-event payload, so
    the frontend can use a single `DistillProgress` type for both
    the initial poll and the live updates. When no run is in flight
    the response is `{isRunning: false, ...}` — i.e. an "idle" state
    the UI can render as a hidden progress bar.
    """
    return progress_store.snapshot()


# How often the SSE handler emits a synthetic `keepalive` event when
# the pipeline is quiet. 15s is well under typical reverse-proxy /
# browser idle-connection timeouts and keeps the connection warm
# without flooding the wire.
_SSE_KEEPALIVE_SEC = 15.0
# How long the SSE handler waits for a real event before giving up
# and closing the stream. We don't actually want this to trip while
# a run is in flight (the pipeline can be slow on a long batch), so
# this is set high — 30 minutes — and the connection is closed
# normally by the `end_run` push when the run finishes.
_SSE_HARD_TIMEOUT_SEC = 30 * 60


@app.get("/api/distill/status/stream")
async def distill_status_stream():
    """Server-Sent Events stream of distill progress.

    The browser connects with a single ``EventSource`` and receives
    one ``data: {...JSON...}`` event per progress push (throttled to
    100ms by the store, so a 50-item batch over 30s yields ~300
    events, not 5000). Between real events we emit an SSE comment
    frame every 15s to keep the connection alive.

    Connection lifecycle: while no run is in flight the stream stays
    OPEN (kept warm by the keepalive comments) — it does NOT close on
    the initial idle snapshot. It closes only after a run that this
    consumer observed as running has ended (the ``isRunning=false``
    transition event is the last one), at which point the browser's
    EventSource reconnects and the cycle repeats. Closing on every
    idle snapshot (the pre-v0.2c behaviour) made the EventSource
    reconnect every ~3s for the whole app lifetime.

    Wire format
    -----------
    * Real updates: ``data: {"isRunning":true,"distilled":5,"pending":10,...}\\n\\n``
    * Keepalive:    ``: keepalive\\n\\n`` (SSE comment; ignored by EventSource)
    """
    async def event_gen():
        queue = progress_store.subscribe()
        last_keepalive = time.monotonic()
        # Whether THIS consumer has seen the run in a running state.
        # We only close the stream on a running→idle transition; the
        # initial idle snapshot must NOT close it, otherwise an idle
        # app makes the EventSource reconnect every ~3s forever.
        had_running = False
        try:
            initial = progress_store.snapshot()
            had_running = initial["isRunning"]
            yield f"data: {json.dumps(initial, ensure_ascii=False)}\n\n"
            # Hard timeout safety: if a pipeline run hangs forever
            # (e.g. distiller deadlock), close the connection so
            # the browser sees a clean disconnect and can decide
            # whether to reconnect. For idle connections this just
            # means one clean reconnect every 30 minutes.
            deadline = time.monotonic() + _SSE_HARD_TIMEOUT_SEC
            while True:
                now = time.monotonic()
                if now >= deadline:
                    log.warning("[distill-status-sse] hard timeout; closing")
                    break
                if now - last_keepalive >= _SSE_KEEPALIVE_SEC:
                    yield ": keepalive\n\n"
                    last_keepalive = now
                try:
                    snap = await asyncio.wait_for(queue.get(), timeout=_SSE_KEEPALIVE_SEC)
                except asyncio.TimeoutError:
                    # Loop back; the keepalive check above will
                    # emit a comment if needed.
                    continue

                if not snap:  # SidecarServer is draining HTTP connections.
                    break
                yield f"data: {json.dumps(snap, ensure_ascii=False)}\n\n"
                if snap.get("isRunning", False):
                    had_running = True
                elif had_running:
                    # Running → idle transition: final event of this
                    # run — close so the client doesn't sit on a
                    # quiet connection; it reconnects for the next.
                    break
        finally:
            progress_store.unsubscribe(queue)

    return StreamingResponse(
        event_gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            # Disable nginx-style buffering: the browser should see
            # events as soon as we yield them. Without this some
            # proxies buffer the whole response until completion,
            # which defeats the purpose of SSE.
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive",
        },
    )


@app.post("/api/distill/redistill", response_model=RedistillResponse)
async def trigger_redistill(batch_limit: int = Query(1000, ge=1, le=5000)) -> RedistillResponse:
    if not (await privacy.read()).distillation:
        raise HTTPException(409, "distillation disabled")
    if not settings.is_provider_configured(settings.load_active_provider()["provider"]):
        raise HTTPException(503, "distiller is not configured")
    await orchestrator.claim_redistill_slot()
    try:
        count, started = await app.state.processor.enqueue_missing("distill", batch_limit)
    finally:
        orchestrator.redistill_running = False
    return RedistillResponse(started_at=started, started_pending=count)


@app.post("/api/qa")
async def answer_question(req: qa.Question) -> qa.Answer:
    return await qa.ask(req)


@app.post("/api/qa/timeline")
async def question_timeline(req: qa.Question, offset: int = Query(0, ge=0, le=_MAX_SQLITE_INTEGER)) -> qa.Timeline:
    return await qa.timeline(req, offset)


@app.post("/api/qa/export")
async def export_answer(result: qa.Answer) -> dict[str,str]:
    try:
        return {"path": await qa.export(result)}
    except ValueError as exc:
        raise HTTPException(409,"evidence changed") from exc


@app.get("/api/questions")
async def saved_questions() -> list[qa.SavedQuestion]:
    return await qa.saved()


@app.post("/api/questions")
async def save_question(req: qa.Question) -> dict[str,str]:
    return {"id":await qa.save(req)}


@app.post("/api/questions/{question_id}/ask")
async def revisit_question(question_id: str) -> qa.Answer:
    result=await qa.revisit(question_id)
    if result is None:
        raise HTTPException(404,"unknown question")
    return result


@app.delete("/api/questions/{question_id}")
async def remove_question(question_id: str) -> dict[str,bool]:
    async with write_transaction() as tx:
        await tx.execute("DELETE FROM saved_questions WHERE id=?", (question_id,))
    return {"ok":True}


@app.get("/api/events")
async def list_events(
    event_id: str | None = Query(None,alias="eventId"),
    include_muted: bool = Query(False,alias="includeMuted"),
    limit: int = Query(50,ge=1,le=200), offset: int = Query(0,ge=0),
    q: str = Query("",max_length=200), interest: bool = True,
) -> events.Feed:
    return await events.feed(event_id=event_id, include_muted=include_muted,
                             limit=limit, offset=offset, q=q, interest=interest)


@app.post("/api/events/edit")
async def edit_event(command: events.Edit) -> dict[str,str]:
    try:
        return {"eventId": await events.edit(command)}
    except ValueError as exc:
        raise HTTPException(409, "invalid event selection") from exc


@app.post("/api/events/topics")
async def follow_topic(command: events.Follow) -> dict[str,bool]:
    try:
        await events.follow(command)
    except ValueError as exc:
        raise HTTPException(422, "invalid topic") from exc
    return {"ok": True}


@app.get("/api/briefs")
async def editions() -> list[events.Edition]:
    return await events.editions()


@app.get("/api/briefs/{day}")
async def get_brief(
    day: date, include_muted: bool = Query(False, alias="includeMuted"),
    limit: int = Query(50,ge=1,le=200), offset: int = Query(0,ge=0),
    q: str = Query("",max_length=200), interest: bool = True,
) -> events.Feed:
    return await events.feed(day=day, include_muted=include_muted, limit=limit, offset=offset,
                             q=q, interest=interest)


@app.post("/api/briefs/{day}")
async def generate_brief(day: date) -> events.Feed:
    await events.generate(day)
    return await events.feed(day=day)


@app.get("/api/settings/privacy")
async def privacy_settings() -> privacy.Choices:
    return await privacy.read()


@app.put("/api/settings/privacy")
async def update_privacy_settings(choices: privacy.Choices) -> privacy.Choices:
    # Serialize policy changes with job claims. Already-started requests
    # cannot be recalled, but no further work may start after the change.
    async with app.state.processor.lock:
        return await privacy.save(choices)


@app.get("/api/processing")
async def processing_status() -> Status:
    return await app.state.processor.status()


@app.get("/api/processing/tasks")
async def processing_tasks(
    limit: int = Query(20, ge=1, le=100), offset: int = Query(0, ge=0),
) -> list[RetryTask]:
    return await retry_tasks(limit, offset)


@app.post("/api/processing")
async def control_processing(cmd: Control) -> Status:
    await app.state.processor.control(cmd)
    return await app.state.processor.status()


@app.post("/api/backups")
async def create_backup() -> backups.BackupInfo:
    return await backups.create()


@app.post("/api/backups/restore")
async def restore_backup(request: Request, confirm: str | None = None) -> backups.BackupInfo:
    """Preview an uploaded archive. Require its verified checksum to replace the library."""
    if request.headers.get("content-type", "").split(";")[0] != "application/json":
        raise HTTPException(415, "JSON required")
    blob = await request.body()
    try:
        if confirm is None:
            return await backups.restore(blob, None)
        processor = app.state.processor
        async with orchestrator.get_sync_lock(), processor.lock:
            if orchestrator.inflight_jobs or processor.active or await store.is_any_job_running():
                raise HTTPException(409, "stop active jobs before restoring")
            result = await backups.restore(blob, confirm)
            processor.key_invalid = False
            if progress_store.snapshot()["isRunning"]:
                await progress_store.end_run(finished_at_iso=processing_now(), error="cancelled")
            return result
    except (ValueError, TypeError, OverflowError, sqlite3.IntegrityError) as exc:
        raise HTTPException(400, "invalid backup") from exc


# ---- Settings (LLM provider) --------------------------------------------


@app.get(
    "/api/settings/providers",
    response_model=list[settings.ProviderSchema],
    response_model_by_alias=True,
)
async def list_provider_schemas() -> list[settings.ProviderSchema]:
    """Static metadata describing each supported provider's Settings-UI shape.

    v0.2b pruned the provider list down to 2 (DeepSeek + MiniMax) — see
    `distillers/registry.py:PROVIDERS`. This docstring used to say "all 5
    providers"; kept generic now so it doesn't drift again if the count
    changes.

    The frontend uses this to decide which input fields to render
    after the user picks a provider from the dropdown.
    """
    return list(settings.PROVIDER_SCHEMAS)


@app.get(
    "/api/settings/llm",
    response_model=settings.LlmConfig,
    response_model_by_alias=True,
)
async def get_llm_config() -> settings.LlmConfig:
    """Current active LLM configuration (no API key returned)."""
    return settings.get_llm_status()


async def _reject_llm_api_key(request: Request) -> None:
    # Run before body validation so a validation error cannot echo a key
    # provided alongside a missing or invalid configuration field.
    try:
        body = await request.json()
    except (ValueError, UnicodeError, RecursionError):
        return
    if isinstance(body, dict) and {"apiKey", "api_key"}.intersection(body):
        raise HTTPException(400, "api_key not accepted via HTTP, use Tauri command")


@app.post(
    "/api/settings/llm",
    response_model=settings.LlmConfig,
    response_model_by_alias=True,
    dependencies=[Depends(_reject_llm_api_key)],
)
async def set_llm_config(payload: settings.LlmConfigUpdate) -> settings.LlmConfig:
    """Switch the active LLM provider.

    The body MUST NOT include ``api_key`` — Tauri writes the key to the
    OS keychain and (re)launches the sidecar with the right env vars.
    If ``api_key`` is present in the body, we reject it with 400 so
    keys can never transit through the sidecar.

    Side effects on success:
      * rewrite ``active_provider.json``
      * best-effort hot-swap the cached distiller (a real change
        requires restarting the sidecar)
    """
    # Pydantic's exclude=True keeps api_key OUT of the serialized
    # response, but it still parses it on the way in. Read it back
    # off the model and reject explicitly — keys never transit HTTP.
    if "api_key" in payload.model_fields_set:
        raise HTTPException(
            400,
            "api_key not accepted via HTTP, use Tauri command",
        )

    provider = payload.provider
    if provider not in {s.id for s in settings.PROVIDER_SCHEMAS}:
        raise HTTPException(400, f"unknown provider: {provider!r}")

    try:
        settings.set_active_provider(
            provider,
            model=payload.model,
            base_url=payload.base_url,
        )
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    # Best-effort hot-swap. Pipeline builds a fresh distiller per job
    # anyway, so this only matters for any code path that reads the
    # cached one. We log and move on if it fails.
    global _current_distiller
    try:
        _current_distiller = _registry_get_distiller(
            provider, model=payload.model, base_url=payload.base_url,
        )
    except Exception as exc:  # noqa: BLE001
        log.warning(
            "[prism-sidecar] hot-swap distiller failed (will rebuild next job): %s",
            exc,
        )

    return settings.get_llm_status()
