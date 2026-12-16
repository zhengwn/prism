"""SQLite connections and schema migration.

Writes share one connection. Store reads use another so they see only
committed data while an async writer works through its transaction.
"""

from __future__ import annotations

import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator

import aiosqlite

from prism_sidecar import config as _config

log = logging.getLogger(__name__)

# Use module-level access (not `from config import PRISM_DB_PATH`) so
# tests that monkeypatch `prism_sidecar.config.PRISM_DB_PATH` actually
# take effect when init_db() runs.
PRISM_DB_PATH = _config.PRISM_DB_PATH
PRISM_DATA_DIR = _config.PRISM_DATA_DIR

# Schema version. Bump on every migration; the `_meta` table records what
# the on-disk DB is at so we can run upgrade migrations in order.
#
# v1: initial schema (sources, items, sync_log, sync_jobs, _meta)
# v2: add FTS5 virtual table `items_fts` for full-text search across
#     title_en / title_zh / summary_en / summary_zh / key_points_zh /
#     tags_zh, with triggers that keep it in sync with the items table.
# v3: rebuild `items_fts` as a self-contained (non-external-content)
#     FTS5 table whose text is CJK-segmented in Python before insert
#     (see fts5.segment_cjk). unicode61 treats a CJK run as ONE token,
#     so the v2 index could never match "协作" inside "开源协作新工具";
#     per-char segmentation + phrase queries fixes Chinese substring
#     search. Index maintenance for INSERT/UPDATE moves into store.py
#     (SQL triggers can't segment); only the DELETE trigger remains.
# v4: add `webhooks` table (external-agent callbacks). Pure additive.
# v5 (v0.5): add `item_tags` table — user-applied tags, distinct from the
#     distiller's auto `items.tags_zh`. Pure additive (CREATE TABLE IF NOT
#     EXISTS in SCHEMA_SQL is idempotent on every init, like webhooks was),
#     so no dedicated migration step is needed — only the version bump.
# v6: add `items.content` — the raw fetched content (article body /
#     subtitle markdown), truncated at store time. Before v6 only a
#     280-char summary placeholder survived the initial insert, so a
#     redistill re-prompted the LLM with almost nothing — a video item
#     whose first distillation had a 20k-char subtitle would redistill
#     from its title alone. Additive ALTER; the column is nullable and
#     old rows simply keep the pre-v6 (lossy) redistill behaviour.
# v7: per-stage failure counts for each source sync.
# v8: full raw text in FTS, durable processing and source controls.
# v9: event membership, editorial decisions and daily editions.
# v10: saved questions, filters and local evidence watermarks.
# v11: independent units with a verbatim citation and optimistic revision.
# v12: revision snapshots and manually approved links.
# v13: independent private notes, including original material and history.
# v14: project connections and immutable Agent submissions.
# v15: revision history and explicitly authorized change proposals.
SCHEMA_VERSION = 15


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    url TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    config_json TEXT,
    last_synced_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    url TEXT NOT NULL UNIQUE,
    title_en TEXT NOT NULL,
    title_zh TEXT,
    summary_en TEXT,
    summary_zh TEXT,
    key_points_zh TEXT,
    tags_zh TEXT,
    author TEXT,
    published_at TEXT NOT NULL,
    fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
    distilled_at TEXT,
    status TEXT NOT NULL DEFAULT 'unread',
    content_type TEXT NOT NULL,
    duration_sec INTEGER,
    metadata_json TEXT,
    content TEXT,
    FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_items_source ON items(source_id);
CREATE INDEX IF NOT EXISTS idx_items_published ON items(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);

CREATE TABLE IF NOT EXISTS events (
    id TEXT PRIMARY KEY NOT NULL,
    muted INTEGER NOT NULL DEFAULT 0 CHECK(muted IN (0,1)),
    merged_into TEXT REFERENCES events(id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE IF NOT EXISTS daily_briefs (
    day TEXT PRIMARY KEY NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS event_items (
    item_id TEXT PRIMARY KEY NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL REFERENCES events(id),
    day TEXT NOT NULL REFERENCES daily_briefs(day),
    stamp INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS event_terms (
    item_id TEXT NOT NULL REFERENCES event_items(item_id) ON DELETE CASCADE,
    term TEXT NOT NULL,
    stamp INTEGER NOT NULL,
    PRIMARY KEY(item_id,term)
);
CREATE INDEX IF NOT EXISTS event_candidates ON event_terms(term,stamp);
CREATE INDEX IF NOT EXISTS event_day ON event_items(day,event_id);
CREATE INDEX IF NOT EXISTS event_first ON event_items(event_id,day);
CREATE TABLE IF NOT EXISTS event_edits (
    id INTEGER PRIMARY KEY,
    action TEXT NOT NULL CHECK(action IN ('merge','split')),
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    from_id TEXT NOT NULL REFERENCES events(id),
    to_id TEXT NOT NULL REFERENCES events(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS followed_topics (topic TEXT PRIMARY KEY NOT NULL);

CREATE TABLE IF NOT EXISTS saved_questions (
    id TEXT PRIMARY KEY NOT NULL,
    request TEXT NOT NULL UNIQUE,
    seen_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS processing (
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    stage TEXT NOT NULL CHECK(stage IN ('distill','embed')),
    state TEXT NOT NULL DEFAULT 'queued'
        CHECK(state IN ('queued','running','done','failed','cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_try REAL NOT NULL DEFAULT 0,
    error TEXT,
    notify INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (item_id,stage)
);
CREATE INDEX IF NOT EXISTS processing_ready ON processing(stage,state,next_try);
CREATE TABLE IF NOT EXISTS processing_paused (
    source_id TEXT PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS processing_budget (
    id INTEGER PRIMARY KEY CHECK(id=1),
    day TEXT NOT NULL DEFAULT '',
    used INTEGER NOT NULL DEFAULT 0,
    daily_limit INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO processing_budget(id) VALUES (1);

CREATE TABLE IF NOT EXISTS sync_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source_id TEXT,
    job_id TEXT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    items_new INTEGER DEFAULT 0,
    items_distilled INTEGER DEFAULT 0,
    error TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_log_job ON sync_log(job_id);
CREATE INDEX IF NOT EXISTS idx_sync_log_source ON sync_log(source_id);

CREATE TABLE IF NOT EXISTS sync_jobs (
    job_id TEXT PRIMARY KEY,
    source_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    started_at TEXT NOT NULL,
    finished_at TEXT,
    items_new INTEGER DEFAULT 0,
    items_distilled INTEGER DEFAULT 0,
    sources_total INTEGER DEFAULT 0,
    sources_done INTEGER DEFAULT 0,
    error TEXT
);

CREATE INDEX IF NOT EXISTS idx_sync_jobs_status ON sync_jobs(status);

CREATE TABLE IF NOT EXISTS _meta (
    key TEXT PRIMARY KEY,
    value TEXT
);

-- v4 (v0.3): webhook registrations. External agents register a callback URL
-- (via the MCP prism_register_webhook tool); the sidecar POSTs matching new
-- items to it after a sync. Pure additive table — no rebuild migration.
CREATE TABLE IF NOT EXISTS webhooks (
    id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    secret TEXT NOT NULL,
    source_id TEXT,
    tag TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    fail_streak INTEGER NOT NULL DEFAULT 0,
    last_status TEXT,
    last_delivered_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_webhooks_enabled ON webhooks(enabled);

-- v5 (v0.5): user-applied tags. Distinct from the distiller's auto
-- `items.tags_zh` (which stays as-is and remains FTS-searchable). One row
-- per (item, tag); ON DELETE CASCADE drops an item's tags when it's removed.
CREATE TABLE IF NOT EXISTS item_tags (
    item_id TEXT NOT NULL,
    tag TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (item_id, tag),
    FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_item_tags_tag ON item_tags(tag);
"""


# v3 FTS5 DDL — kept outside SCHEMA_SQL so older installs can be
# migrated forward without recreating the items / sources tables.
# The migration runs once, in order, in _run_migrations below.
#
# v3 design notes:
#   * NOT an external-content table (v2 used content='items'). The
#     indexed text is the CJK-segmented form (fts5.segment_cjk), which
#     differs from what the items table stores, so the index must own
#     its copy of the text.
#   * Plain `unicode61` tokenizer. Segmentation happens in Python;
#     the tokenizer just splits on the spaces we inserted.
#   * INSERT/UPDATE maintenance lives in store.py (_fts_upsert). Only
#     row deletion is handled by a trigger (a rowid-based DELETE needs
#     no segmentation, and it also covers ON DELETE CASCADE from
#     sources → items).
_FTS5_DDL = (
    "CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5("
    "title_en, title_zh, summary_en, summary_zh, key_points_zh, tags_zh, content, "
    "tokenize='unicode61'"
    ")"
)

_V3_DELETE_TRIGGER_DDL = (
    "CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN "
    "DELETE FROM items_fts WHERE rowid = old.rowid; "
    "END"
)


_db: aiosqlite.Connection | None = None
_read_db: aiosqlite.Connection | None = None

# v0.5: whether the sqlite-vec extension loaded and the `items_vec` vector
# table is usable. Best-effort — if the extension can't load (e.g. a
# sqlite3 build with extension loading disabled, or the frozen binary
# without the bundled .dylib), semantic search is simply off and the app
# runs on FTS5. Read via `vec_available()`.
_vec_available: bool = False


def vec_available() -> bool:
    """True when the sqlite-vec `items_vec` table is loaded and usable."""
    return _vec_available


async def _load_vec(db: aiosqlite.Connection) -> None:
    import sqlite_vec

    await db.enable_load_extension(True)
    try:
        await db.load_extension(sqlite_vec.loadable_path())
    finally:
        await db.enable_load_extension(False)


async def _init_vec(db: aiosqlite.Connection, reader: aiosqlite.Connection) -> None:
    """Load sqlite-vec and create the `items_vec` vector table (best-effort).

    The table is a vec0 virtual table keyed by item_id, one row per
    embedded item. It is NOT part of SCHEMA_SQL because it depends on the
    extension being loaded first, and creating it is idempotent
    (IF NOT EXISTS), so it's rebuildable without a schema-version bump.
    Install the delete trigger on this connection only so writes still
    work when the extension is unavailable on a later startup.
    """
    global _vec_available
    try:
        from prism_sidecar.embeddings import EMBED_DIM

        await _load_vec(db)
        if db is not reader:
            await _load_vec(reader)

        await db.execute("BEGIN IMMEDIATE")
        await db.execute(
            "CREATE VIRTUAL TABLE IF NOT EXISTS items_vec USING vec0("
            f"item_id TEXT PRIMARY KEY, embedding FLOAT[{EMBED_DIM}])"
        )
        # Previous versions and connections without sqlite-vec can
        # delete items while leaving their embeddings behind.
        if await db.execute_fetchall("SELECT 1 FROM _meta WHERE key='reset_vectors'"):
            await db.execute("DELETE FROM items_vec")
            await db.execute("DELETE FROM _meta WHERE key='reset_vectors'")
        else:
            await db.execute("DELETE FROM items_vec WHERE item_id NOT IN (SELECT id FROM items)")
        await db.execute(
            "CREATE TEMP TRIGGER items_vec_ad AFTER DELETE ON main.items BEGIN "
            "DELETE FROM items_vec WHERE item_id = old.id; END"
        )
        await db.commit()
        _vec_available = True
        log.info("[prism-sidecar] sqlite-vec loaded; semantic search enabled")
    except Exception as e:  # pragma: no cover - env-dependent
        await db.rollback()
        _vec_available = False
        log.warning(
            "[prism-sidecar] sqlite-vec unavailable (%s); semantic search off, "
            "falling back to FTS5",
            e,
        )


def _ensure_data_dir() -> None:
    """Create the data directory if it doesn't exist."""
    _config.PRISM_DATA_DIR.mkdir(parents=True, exist_ok=True)


async def _run_migrations(db: aiosqlite.Connection) -> None:
    """Upgrade the baseline schema inside the caller's write transaction."""
    # Read the version after taking the write lock in init_db(). The
    # sidecar and a separate MCP process can open the same DB together.
    cur = await db.execute(
        "SELECT value FROM _meta WHERE key = 'schema_version'"
    )
    row = await cur.fetchone()
    current_version = int(row[0]) if row else 0
    if current_version >= SCHEMA_VERSION:
        return

    # v6: raw content column for redistill quality. Guarded by a
    # PRAGMA check (not the version number) so it's idempotent for
    # both paths: fresh installs already have the column via
    # SCHEMA_SQL's CREATE TABLE, upgrades get it via ALTER.
    cur = await db.execute("PRAGMA table_info(items)")
    existing_cols = {row[1] for row in await cur.fetchall()}
    if "content" not in existing_cols:
        await db.execute("ALTER TABLE items ADD COLUMN content TEXT")

    if current_version < 11:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS knowledge_units (
                id TEXT PRIMARY KEY NOT NULL,
                item_id TEXT NOT NULL REFERENCES items(id) ON DELETE RESTRICT,
                kind TEXT NOT NULL, title TEXT NOT NULL, claim TEXT NOT NULL,
                problem TEXT NOT NULL, principle TEXT NOT NULL, practice TEXT NOT NULL,
                conditions TEXT NOT NULL, limitations TEXT NOT NULL, quote TEXT NOT NULL,
                start_pos INTEGER NOT NULL, fingerprint TEXT NOT NULL,
                state TEXT NOT NULL, revision INTEGER NOT NULL, updated_at TEXT NOT NULL,
                UNIQUE(item_id,quote,claim)
            )
        """)
        await db.execute("CREATE INDEX IF NOT EXISTS units_recent ON knowledge_units(updated_at DESC,id)")

    if current_version < 12:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS unit_history (
                unit_id TEXT NOT NULL REFERENCES knowledge_units(id) ON DELETE CASCADE,
                revision INTEGER NOT NULL, snapshot TEXT NOT NULL,
                PRIMARY KEY(unit_id,revision)
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS unit_links (
                id TEXT PRIMARY KEY NOT NULL,
                base TEXT NOT NULL REFERENCES knowledge_units(id) ON DELETE CASCADE,
                peer TEXT NOT NULL REFERENCES knowledge_units(id) ON DELETE CASCADE,
                base_revision INTEGER NOT NULL, peer_revision INTEGER NOT NULL,
                relation TEXT NOT NULL, CHECK(base<>peer)
            )
        """)
        await db.execute("CREATE UNIQUE INDEX IF NOT EXISTS unit_pair ON unit_links(min(base,peer),max(base,peer))")
        await db.execute("CREATE INDEX IF NOT EXISTS unit_base ON unit_links(base)")
        await db.execute("CREATE INDEX IF NOT EXISTS unit_peer ON unit_links(peer)")
        await db.execute("CREATE INDEX IF NOT EXISTS unit_problem ON knowledge_units(problem)")
        await db.execute("""
            CREATE VIEW IF NOT EXISTS live_links AS
            SELECT l.* FROM unit_links l
            JOIN knowledge_units a ON a.id=l.base AND a.revision=l.base_revision
            JOIN knowledge_units b ON b.id=l.peer AND b.revision=l.peer_revision
        """)

    if current_version < 13:
        await db.execute("""
            CREATE TABLE IF NOT EXISTS note_revisions (
                id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0),
                snapshot TEXT NOT NULL, PRIMARY KEY(id, revision)
            )
        """)

    if current_version < 14:
        await db.execute("CREATE TABLE IF NOT EXISTS agent_projects (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE)")
        await db.execute("""
            CREATE TABLE IF NOT EXISTS agent_grants (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES agent_projects(id),
                mode TEXT NOT NULL CHECK(mode IN ('read','direct','pending')), digest TEXT NOT NULL UNIQUE
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS agent_records (
                id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES agent_projects(id),
                agent_id TEXT NOT NULL, request_id TEXT NOT NULL, snapshot TEXT NOT NULL,
                UNIQUE(project_id, agent_id, request_id)
            )
        """)

    if current_version < 15:
        columns = await db.execute_fetchall("PRAGMA table_info(agent_grants)")
        if not any(row[1] == "can_suggest" for row in columns):
            await db.execute("ALTER TABLE agent_grants ADD COLUMN can_suggest INTEGER NOT NULL DEFAULT 0")
        await db.execute("""
            CREATE TABLE IF NOT EXISTS agent_history (
                record_id TEXT NOT NULL REFERENCES agent_records(id) ON DELETE CASCADE,
                revision INTEGER NOT NULL, snapshot TEXT NOT NULL, PRIMARY KEY(record_id, revision)
            )
        """)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS agent_proposals (
                id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES agent_records(id) ON DELETE CASCADE,
                agent_id TEXT NOT NULL, request_id TEXT NOT NULL, snapshot TEXT NOT NULL,
                UNIQUE(agent_id, request_id)
            )
        """)
        await db.execute("CREATE INDEX IF NOT EXISTS proposal_record ON agent_proposals(record_id)")

    if current_version < 8:
        # Rebuild in the migration transaction. Stream rows since subtitle
        # bodies can be large. A failed backfill rolls back to the old index.
        for ddl in (
            "DROP TRIGGER IF EXISTS items_ai",
            "DROP TRIGGER IF EXISTS items_ad",
            "DROP TRIGGER IF EXISTS items_au",
            "DROP TABLE IF EXISTS items_fts",
        ):
            await db.execute(ddl)
        await db.execute(_FTS5_DDL)
        await db.execute(_V3_DELETE_TRIGGER_DDL)
        from prism_sidecar.store.items import _fts_upsert

        async with db.execute("SELECT id FROM items") as rows:
            async for (item_id,) in rows:
                await _fts_upsert(db, item_id)

    from prism_sidecar.events import backfill
    await backfill(db)

    cur = await db.execute("PRAGMA table_info(sync_log)")
    log_columns = {row[1] for row in await cur.fetchall()}
    for column in ("failed_fetch", "failed_insert", "failed_distill"):
        if column not in log_columns:
            await db.execute(f"ALTER TABLE sync_log ADD COLUMN {column} INTEGER NOT NULL DEFAULT 0")

    await db.execute(
        "INSERT OR REPLACE INTO _meta(key, value) VALUES('schema_version', ?)",
        (str(SCHEMA_VERSION),),
    )


async def init_db(db_path: Path | None = None) -> aiosqlite.Connection:
    """Initialize the database; returns the connection.

    Idempotent — safe to call multiple times.
    """
    global _db, _read_db
    if _db is not None:
        return _db

    _ensure_data_dir()
    target = db_path or _config.PRISM_DB_PATH

    db = await aiosqlite.connect(str(target))
    reader = db
    try:
        # Foreign-key cascades need to be enabled on each connection.
        await db.execute("PRAGMA foreign_keys = ON")
        await db.execute("PRAGMA busy_timeout = 5000")
        await db.execute("PRAGMA journal_mode = WAL")

        await db.executescript(SCHEMA_SQL)
        # Serialize upgrades across processes and publish rebuilt tables
        # together with the schema version.
        await db.execute("BEGIN IMMEDIATE")
        await _run_migrations(db)
        await db.commit()
        if str(target) != ":memory:":
            reader = await aiosqlite.connect(str(target))
            await reader.execute("PRAGMA query_only = ON")
        await _init_vec(db, reader)
    except BaseException:
        if reader is not db:
            await reader.close()
        await db.close()
        raise

    _db = db
    _read_db = reader
    log.info("[prism-sidecar] db initialized at %s", target)
    return db


async def close_db() -> None:
    """Close the shared connections (called from FastAPI lifespan)."""
    global _db, _read_db, _vec_available
    if _db is not None:
        if _read_db is not None and _read_db is not _db:
            await _read_db.close()
        await _db.close()
        _db = None
        _read_db = None
        _vec_available = False


def get_db() -> aiosqlite.Connection:
    """Return the shared writer. Caller must `await init_db()` first."""
    if _db is None:
        raise RuntimeError("DB not initialized — call init_db() during startup")
    return _db


def get_read_db() -> aiosqlite.Connection:
    """Return the committed-data connection for store reads."""
    if _read_db is None:
        raise RuntimeError("DB not initialized — call init_db() during startup")
    return _read_db


@asynccontextmanager
async def db_session() -> AsyncIterator[aiosqlite.Connection]:
    """Context manager that yields a fresh connection (for tests).

    Use this in test code that wants to run against a tmp file. In
    production, prefer `get_db()`.
    """
    _ensure_data_dir()
    async with aiosqlite.connect(str(_config.PRISM_DB_PATH)) as db:
        await db.execute("PRAGMA foreign_keys = ON")
        await db.executescript(SCHEMA_SQL)
        yield db


__all__ = [
    "SCHEMA_SQL",
    "SCHEMA_VERSION",
    "init_db",
    "close_db",
    "get_db",
    "get_read_db",
    "db_session",
    "vec_available",
]
