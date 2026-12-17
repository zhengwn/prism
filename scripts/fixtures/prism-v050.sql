-- Prism 0.5.0 schema v6 fixture, extracted from 07afa94. No user data.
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
CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(title_en, title_zh, summary_en, summary_zh, key_points_zh, tags_zh, tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN DELETE FROM items_fts WHERE rowid = old.rowid; END;
INSERT INTO _meta(key,value) VALUES('schema_version','6');
