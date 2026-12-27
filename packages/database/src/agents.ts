import type { SQLOutputValue } from 'node:sqlite';
import type { Database } from './sqlite.js';
import { writer } from './transaction.js';

// Grant cleanup is opportunistic. Project expiry on every live read, even while the
// OAuth provider is idle. A pre-Schema 6 connection may have no persisted Grant.
// As in oauthStore.prune, a live Grant in another namespace keeps the binding active.
const connections = `(SELECT c.*, coalesce(c.revoked_at, CASE WHEN c.oauth_client_id IS NOT NULL THEN (
    SELECT max(g.expires_at) * 1000 FROM oauth_records g
    WHERE g.model='Grant' AND g.grant_digest=c.key_digest HAVING max(g.expires_at)<=unixepoch()
  ) END) AS inactive_at FROM agent_connections c)`;
export const activeConnections = `(SELECT * FROM ${connections} WHERE inactive_at IS NULL)`;

export function createAgentTables(db: Database) {
  db.exec(`
    CREATE TABLE agent_connections (
      id TEXT PRIMARY KEY,
      library_id TEXT NOT NULL,
      root_id TEXT NOT NULL,
      name TEXT NOT NULL,
      access TEXT NOT NULL CHECK (access IN ('read', 'create', 'write')),
      key_digest TEXT UNIQUE,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER,
      CHECK ((key_digest IS NULL) = (revoked_at IS NOT NULL)),
      FOREIGN KEY (library_id, root_id) REFERENCES documents(library_id, id)
    ) STRICT;
    CREATE INDEX connections_by_library ON agent_connections(library_id, root_id);
    ALTER TABLE revisions ADD COLUMN agent_id TEXT REFERENCES agent_connections(id);
    CREATE TRIGGER revision_agent_library BEFORE INSERT ON revisions
      WHEN NEW.agent_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM agent_connections WHERE id=NEW.agent_id
          AND library_id=NEW.library_id AND revoked_at IS NULL
      ) BEGIN SELECT RAISE(ABORT, 'invalid connection'); END;
  `);
}

function identity(row: Record<string, SQLOutputValue>) {
  const access = row.access;
  if (access !== 'read' && access !== 'create' && access !== 'write') throw new Error('Invalid access');
  return {
    id: String(row.id), name: String(row.name), access: access as 'read' | 'create' | 'write',
    ...(row.oauth_client_id !== null && { oauthClientId: String(row.oauth_client_id) }),
    ...(row.suggest_only === 1 && { suggestOnly: true as const }),
    revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
  };
}

function connection(row: Record<string, SQLOutputValue>) {
  return {
    ...identity(row), rootId: String(row.root_id), rootTitle: String(row.title ?? ''), createdAt: Number(row.created_at),
    ...(row.title === null && { rootTrashed: true as const }),
  };
}

export function agentStore(db: Database) {
  // Older service fixtures predate the trash view. A current database must always have it.
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  const roots = version < 11 ? 'documents' : 'live_documents';
  const table = version < 6 ? 'agent_connections' : connections;
  const inactive = version < 6 ? 'a.revoked_at' : 'a.inactive_at';
  const fields = `a.id, a.name, a.access, a.oauth_client_id, ${inactive} AS revoked_at` + (version >= 15 ? ', a.suggest_only' : '');
  const select = `SELECT ${fields}, a.root_id, a.created_at, r.title, l.owner_id
    FROM ${table} a JOIN libraries l ON a.library_id=l.id
    LEFT JOIN ${roots} d ON d.library_id=l.id AND a.root_id=d.id
    LEFT JOIN revisions r ON r.library_id=l.id AND r.document_id=d.id AND r.version=d.current_version`;
  const listing = db.prepare(select + ' WHERE l.owner_id=? ORDER BY a.created_at DESC, a.id');
  const lookup = db.prepare(select + ' WHERE l.owner_id=? AND a.id=?');
  // The original entry page can now be hidden. It is only part of the owner's directory.
  const key = db.prepare(`SELECT ${fields}, l.owner_id
    FROM ${table} a JOIN libraries l ON a.library_id=l.id
    WHERE a.key_digest=? AND ${inactive} IS NULL`);
  const insert = db.prepare(`INSERT INTO agent_connections
    (id, library_id, root_id, name, access, key_digest, created_at, oauth_client_id${version >= 15 ? ', suggest_only' : ''})
    SELECT ?, l.id, d.id, ?, ?, ?, ?, ?${version >= 15 ? ', ?' : ''} FROM libraries l JOIN ${roots} d ON d.library_id=l.id
    WHERE l.owner_id=? AND d.id=?`);
  // Both types can be revoked. Only an API key connection can receive a replacement key.
  const replace = db.prepare(`UPDATE agent_connections SET key_digest=$digest, revoked_at=$revokedAt
    WHERE library_id=(SELECT id FROM libraries WHERE owner_id=$owner) AND id=$id AND revoked_at IS NULL
      AND (oauth_client_id IS NULL OR $digest IS NULL)`);
  return {
    transaction: writer(db),
    list(owner: string) {
      return listing.all(owner).map(connection);
    },
    grant(digest: string) {
      const row = key.get(digest);
      return row && { ...identity(row), owner: String(row.owner_id) };
    },
    create(owner: string, id: string, root: string, name: string, access: string,
        digest: string, now: number, oauthClientId: string | null, suggestOnly = false) {
      if (suggestOnly && version < 15) throw new Error('Suggestions require a database upgrade.');
      const suggestion = version >= 15 ? [Number(suggestOnly)] : [];
      if (!insert.run(id, name, access, digest, now, oauthClientId, ...suggestion, owner, root).changes) return undefined;
      return connection(lookup.get(owner, id)!);
    },
    replace(owner: string, id: string, digest: string | null, revokedAt: number | null) {
      if (!replace.run({ digest, revokedAt, owner, id }).changes) return undefined;
      return connection(lookup.get(owner, id)!);
    },
  };
}
