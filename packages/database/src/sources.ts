import type { SQLOutputValue } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { AgentAccess, Citation, EffectiveAccess, SourceSnapshot, SourceSummary } from '@prism/contracts';
import type { Database } from './sqlite.js';
import { activeConnections } from './agents.js';

export function createSourceTables(db: Database) {
  db.exec(`
    ALTER TABLE libraries ADD COLUMN source_version INTEGER NOT NULL DEFAULT 1 CHECK (source_version > 0);
    CREATE TABLE sources (
      library_id TEXT NOT NULL REFERENCES libraries(id),
      id TEXT NOT NULL,
      current_version INTEGER NOT NULL CHECK (current_version > 0),
      PRIMARY KEY (library_id, id),
      FOREIGN KEY (library_id, id, current_version) REFERENCES source_snapshots(library_id, source_id, version)
        DEFERRABLE INITIALLY DEFERRED
    ) STRICT;
    CREATE TABLE source_snapshots (
      library_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      identity TEXT NOT NULL,
      title TEXT NOT NULL CHECK (length(title) > 0),
      url TEXT NOT NULL,
      author TEXT NOT NULL,
      published TEXT NOT NULL,
      text TEXT NOT NULL,
      collected_at INTEGER NOT NULL,
      owner_id TEXT NOT NULL,
      agent_id TEXT,
      PRIMARY KEY (library_id, source_id, version),
      FOREIGN KEY (library_id, source_id) REFERENCES sources(library_id, id),
      FOREIGN KEY (library_id, owner_id) REFERENCES libraries(id, owner_id),
      FOREIGN KEY (library_id, agent_id) REFERENCES agent_connections(library_id, id)
    ) STRICT;
    -- Identical addresses may exist in independent permission scopes.
    CREATE INDEX snapshot_identity ON source_snapshots(library_id, source_id, identity);
    CREATE TRIGGER source_head BEFORE UPDATE ON sources
      WHEN NEW.library_id<>OLD.library_id OR NEW.id<>OLD.id OR NEW.current_version<>OLD.current_version+1
      BEGIN SELECT RAISE(ABORT, 'invalid source head'); END;
    CREATE TRIGGER snapshot_sequence BEFORE INSERT ON source_snapshots
      WHEN NOT EXISTS (SELECT 1 FROM sources WHERE library_id=NEW.library_id
          AND id=NEW.source_id AND current_version=NEW.version)
        OR NEW.version<>coalesce((SELECT max(version) FROM source_snapshots
          WHERE library_id=NEW.library_id AND source_id=NEW.source_id),0)+1
      BEGIN SELECT RAISE(ABORT, 'invalid snapshot sequence'); END;
    CREATE TRIGGER snapshot_collector BEFORE INSERT ON source_snapshots
      WHEN NEW.agent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM agent_connections
        WHERE library_id=NEW.library_id AND id=NEW.agent_id AND revoked_at IS NULL)
      BEGIN SELECT RAISE(ABORT, 'inactive collector'); END;
    CREATE TRIGGER immutable_snapshot BEFORE UPDATE ON source_snapshots
      BEGIN SELECT RAISE(ABORT, 'immutable snapshot'); END;
    CREATE TRIGGER retain_snapshot BEFORE DELETE ON source_snapshots
      BEGIN SELECT RAISE(ABORT, 'immutable snapshot'); END;

    CREATE TABLE source_permissions (
      library_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      access TEXT NOT NULL CHECK (access IN ('read','create','write')),
      PRIMARY KEY (library_id, source_id, agent_id),
      FOREIGN KEY (library_id, source_id) REFERENCES sources(library_id, id),
      FOREIGN KEY (library_id, agent_id) REFERENCES agent_connections(library_id, id)
    ) STRICT;
    CREATE TRIGGER active_source_permission BEFORE INSERT ON source_permissions
      WHEN NOT EXISTS (SELECT 1 FROM agent_connections
        WHERE library_id=NEW.library_id AND id=NEW.agent_id AND revoked_at IS NULL)
      BEGIN SELECT RAISE(ABORT, 'inactive connection'); END;
    CREATE TABLE document_sources (
      library_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      source_id TEXT NOT NULL,
      PRIMARY KEY (library_id, document_id, source_id),
      FOREIGN KEY (library_id, document_id) REFERENCES documents(library_id, id),
      FOREIGN KEY (library_id, source_id) REFERENCES sources(library_id, id)
    ) STRICT;
    CREATE INDEX source_documents ON document_sources(library_id, source_id, document_id);

    -- A citation survives detaching the source and points to a specific old snapshot.
    CREATE TABLE revision_citations (
      library_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
      source_id TEXT NOT NULL,
      snapshot_version INTEGER NOT NULL,
      locator TEXT NOT NULL CHECK (length(locator)>0),
      quote TEXT,
      PRIMARY KEY (library_id, document_id, version, ordinal),
      FOREIGN KEY (library_id, document_id, version) REFERENCES revisions(library_id, document_id, version),
      FOREIGN KEY (library_id, source_id, snapshot_version) REFERENCES source_snapshots(library_id, source_id, version)
    ) STRICT;

    CREATE TRIGGER source_collected AFTER INSERT ON source_snapshots BEGIN
      UPDATE libraries SET source_version=source_version+1 WHERE id=NEW.library_id;
    END;
    CREATE TRIGGER source_granted AFTER INSERT ON source_permissions BEGIN
      UPDATE libraries SET source_version=source_version+1 WHERE id=NEW.library_id;
    END;
    CREATE TRIGGER source_access_changed AFTER UPDATE OF access ON source_permissions WHEN OLD.access<>NEW.access BEGIN
      UPDATE libraries SET source_version=source_version+1 WHERE id=NEW.library_id;
    END;
    CREATE TRIGGER source_access_removed AFTER DELETE ON source_permissions BEGIN
      UPDATE libraries SET source_version=source_version+1 WHERE id=OLD.library_id;
    END;
    CREATE TRIGGER source_attached AFTER INSERT ON document_sources BEGIN
      UPDATE libraries SET source_version=source_version+1 WHERE id=NEW.library_id;
    END;
    CREATE TRIGGER source_detached AFTER DELETE ON document_sources BEGIN
      UPDATE libraries SET source_version=source_version+1 WHERE id=OLD.library_id;
    END;
    -- A permission review includes the sources cited by every inheriting descendant.
    -- Carrying a citation forward unchanged does not introduce a new source.
    CREATE TRIGGER source_cited AFTER INSERT ON revision_citations
      WHEN NOT EXISTS (
        SELECT 1 FROM revision_citations WHERE library_id=NEW.library_id AND document_id=NEW.document_id
          AND source_id=NEW.source_id AND (version=NEW.version-1 OR (version=NEW.version AND ordinal<NEW.ordinal))
      ) BEGIN
        UPDATE libraries SET source_version=source_version+1 WHERE id=NEW.library_id;
      END;
    -- Restoring a version without citations inserts no citation rows. Compare the two existing sets.
    CREATE TRIGGER source_citations_removed AFTER INSERT ON revision_restores
      WHEN EXISTS (
        SELECT source_id FROM revision_citations WHERE library_id=NEW.library_id
          AND document_id=NEW.document_id AND version=NEW.version-1
        EXCEPT
        SELECT source_id FROM revision_citations WHERE library_id=NEW.library_id
          AND document_id=NEW.document_id AND version=NEW.source_version
      ) BEGIN
        UPDATE libraries SET source_version=source_version+1 WHERE id=NEW.library_id;
      END;
    CREATE TRIGGER source_connection_revoked AFTER UPDATE OF revoked_at ON agent_connections
      WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
        UPDATE libraries SET source_version=source_version+1 WHERE id=NEW.library_id;
      END;
  `);
}

function citationReader(db: Database) {
  const rows = db.prepare(`SELECT source_id, snapshot_version, locator, quote FROM revision_citations
    WHERE library_id=? AND document_id=? AND version=? ORDER BY ordinal`);
  return (library: string, documentId: string, version: number): Citation[] =>
    rows.all(library, documentId, version).map(row => ({
      sourceId: String(row.source_id), snapshot: Number(row.snapshot_version), locator: String(row.locator),
      ...(row.quote !== null && { quote: String(row.quote) }),
    }));
}

export function verifySources(db: Database) {
  if (db.prepare(`SELECT 1 FROM sources s LEFT JOIN source_snapshots p ON p.library_id=s.library_id AND p.source_id=s.id
    GROUP BY s.library_id, s.id HAVING count(p.version)<>s.current_version OR max(p.version)<>s.current_version
    LIMIT 1`).get()) throw new Error('Incomplete source history.');
  if (db.prepare(`SELECT 1 FROM revision_citations GROUP BY library_id, document_id, version
    HAVING max(ordinal)<>count(*)-1 LIMIT 1`).get()) throw new Error('Incomplete citation sequence.');
  // Inherited copies share a comparison, but any damaged copy has a distinct key.
  if (db.prepare(`WITH quoted AS (
      SELECT DISTINCT library_id, source_id, snapshot_version, quote
      FROM revision_citations WHERE quote IS NOT NULL
    ) SELECT 1 FROM quoted c JOIN source_snapshots p
      ON p.library_id=c.library_id AND p.source_id=c.source_id AND p.version=c.snapshot_version
    WHERE c.quote='' OR instr(p.text,c.quote)=0 LIMIT 1`).get()) {
    throw new Error('Citation quote does not match its source snapshot.');
  }
  const citations = citationReader(db);
  const restored = db.prepare('SELECT library_id, document_id, version, source_version FROM revision_restores');
  for (const row of restored.iterate()) {
    const library = String(row.library_id);
    const id = String(row.document_id);
    if (!isDeepStrictEqual(citations(library, id, Number(row.version)), citations(library, id, Number(row.source_version)))) {
      throw new Error('Restored citations do not match their source.');
    }
  }
}

type Row = Record<string, SQLOutputValue>;

function summary(row: Row): SourceSummary {
  return {
    id: String(row.source_id), version: Number(row.version), title: String(row.title), url: String(row.url),
    author: String(row.author), published: String(row.published), collectedAt: Number(row.collected_at),
    collectorId: String(row.agent_id ?? row.owner_id), hasText: Boolean(row.has_text),
    ...(row.agent_id !== null && { agentName: String(row.agent_name) }),
  };
}

function permission(row: Row): AgentAccess {
  if (row.access === 'read' || row.access === 'create' || row.access === 'write') return row.access;
  throw new Error('Invalid source permission.');
}

export function sourceStore(db: Database, index: (library: string, page: SourceSnapshot) => void) {
  const fields = `p.source_id, p.version, p.title, p.url, p.author, p.published, p.collected_at, p.owner_id,
    p.agent_id, a.name AS agent_name, octet_length(p.text)>0 AS has_text`;
  const collector = 'LEFT JOIN agent_connections a ON a.library_id=p.library_id AND a.id=p.agent_id';
  const head = db.prepare(`SELECT p.title, p.version FROM sources s
    JOIN source_snapshots p ON p.library_id=s.library_id AND p.source_id=s.id AND p.version=s.current_version
    WHERE s.library_id=? AND s.id=?`);
  const get = db.prepare(`SELECT ${fields}, p.text FROM sources s
    JOIN source_snapshots p ON p.library_id=s.library_id AND p.source_id=s.id AND p.version=coalesce(?, s.current_version)
    ${collector} WHERE s.library_id=? AND s.id=?`);
  const readers = `FROM source_permissions g JOIN ${activeConnections} c
    ON c.library_id=g.library_id AND c.id=g.agent_id`;
  // The source ID scan precedes the snapshot lookup. Avoid sorting or collecting full texts in memory.
  const visible = `WITH visible AS (
    SELECT s.id,s.current_version FROM sources s WHERE s.library_id=$library AND ($agent IS NULL OR EXISTS (
      SELECT 1 ${readers} WHERE g.library_id=s.library_id AND g.source_id=s.id AND g.agent_id=$agent
    ))
  )`;
  // Valid identifiers are nonempty. Keep a range constraint on the source
  // primary key even on the first page, before checking grants or loading text.
  const list = db.prepare(`${visible} SELECT ${fields}, CASE WHEN $search THEN p.text END AS body FROM visible v
    CROSS JOIN source_snapshots p ON p.library_id=$library AND p.source_id=v.id AND p.version=v.current_version
    ${collector}
    WHERE v.id>coalesce($after,'') ORDER BY v.id`);
  const duplicate = db.prepare(`${visible} SELECT v.id FROM visible v
    WHERE EXISTS (SELECT 1 FROM source_snapshots p
      WHERE p.library_id=$library AND p.source_id=v.id AND p.identity=$identity)
    ORDER BY v.id LIMIT 1`);
  // Older file-only snapshots sometimes hashed just the newly added files.
  // Compare all bindings of each visible version, retaining repeated hashes.
  const duplicateFiles = db.prepare(`${visible} SELECT v.id, p.text FROM visible v
    CROSS JOIN source_snapshots p ON p.library_id=$library AND p.source_id=v.id
    WHERE p.url='' AND (
      SELECT json_group_array(a.sha256 ORDER BY a.sha256) FROM attachment_bindings b
      JOIN attachments a ON a.library_id=b.library_id AND a.id=b.attachment_id
      WHERE b.library_id=$library AND b.kind='source' AND b.target_id=v.id AND b.version=p.version
    )=$hashes ORDER BY v.id`);
  const create = db.prepare('INSERT INTO sources(library_id, id, current_version) VALUES (?, ?, 1)');
  const advance = db.prepare('UPDATE sources SET current_version=? WHERE library_id=? AND id=? AND current_version=?');
  const append = db.prepare(`INSERT INTO source_snapshots
    (library_id, source_id, version, identity, title, url, author, published, text, collected_at, owner_id, agent_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const access = db.prepare(`SELECT g.access ${readers} WHERE g.library_id=? AND g.source_id=? AND g.agent_id=?`);
  const grants = db.prepare(`SELECT g.agent_id, g.access ${readers} WHERE g.library_id=? AND g.source_id=? ORDER BY g.agent_id`);
  const grantsFor = db.prepare(`SELECT g.source_id, p.title, g.access ${readers}
    JOIN sources s ON s.library_id=g.library_id AND s.id=g.source_id
    JOIN source_snapshots p ON p.library_id=s.library_id AND p.source_id=s.id AND p.version=s.current_version
    WHERE g.library_id=? AND g.agent_id=? ORDER BY p.title, g.source_id`);
  const grant = db.prepare(`INSERT INTO source_permissions(library_id, source_id, agent_id, access)
    VALUES (?, ?, ?, ?) ON CONFLICT(library_id, source_id, agent_id) DO UPDATE SET access=excluded.access`);
  const revoke = db.prepare('DELETE FROM source_permissions WHERE library_id=? AND source_id=? AND agent_id=?');
  const linked = 'FROM document_sources s JOIN live_documents d ON d.library_id=s.library_id AND d.id=s.document_id';
  // The document foreign key guarantees existence. Test membership directly
  // so both lookup directions can stay on their covering association indexes.
  const live = `FROM document_sources s WHERE s.library_id=? AND NOT EXISTS (
    SELECT 1 FROM trash_members t WHERE t.library_id=s.library_id AND t.document_id=s.document_id
  )`;
  const documents = db.prepare(`SELECT s.document_id ${live} AND s.source_id=? ORDER BY s.document_id`);
  const sources = db.prepare(`SELECT s.source_id ${live} AND s.document_id=? ORDER BY s.source_id`);
  // Only the visible summaries contribute to the association version. SQLite can
  // obtain octet_length from the record header without loading the text payload.
  const linkedSummaries = db.prepare(`${visible} SELECT ${fields} ${linked}
    JOIN visible v ON v.id=s.source_id
    CROSS JOIN source_snapshots p ON p.library_id=s.library_id AND p.source_id=v.id AND p.version=v.current_version
    ${collector}
    WHERE s.library_id=$library AND s.document_id=$document ORDER BY s.source_id`);
  const trashed = db.prepare('SELECT 1 FROM trash_members WHERE library_id=? AND document_id=?');
  const citations = citationReader(db);
  const attach = db.prepare('INSERT INTO document_sources(library_id, source_id, document_id) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
  const detach = db.prepare('DELETE FROM document_sources WHERE library_id=? AND source_id=? AND document_id=?');
  const cite = db.prepare(`INSERT INTO revision_citations
    (library_id, document_id, version, ordinal, source_id, snapshot_version, locator, quote)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const state = db.prepare('SELECT source_version FROM libraries WHERE id=?');
  return {
    head(library: string, id: string) {
      const row = head.get(library, id);
      if (!row) throw new Error('Missing associated source.');
      return { title: String(row.title), version: Number(row.version) };
    },
    get(library: string, id: string, version?: number): SourceSnapshot | undefined {
      const row = get.get(version ?? null, library, id);
      return row && { ...summary(row), text: String(row.text) };
    },
    list(library: string, agentId: string | null, query: string, after: string | null, limit: number,
        mask: (text: string) => string = text => text): SourceSummary[] {
      const items: SourceSummary[] = [];
      const needle = query.toLowerCase();
      if (limit <= 0) return items;
      for (const row of list.iterate({ library, agent: agentId, after, search: needle ? 1 : 0 })) {
        const item = summary(row);
        item.title = mask(item.title);
        item.url = mask(item.url);
        item.author = mask(item.author);
        item.published = mask(item.published);
        if (item.agentName) item.agentName = mask(item.agentName);
        if (needle && ![item.title, item.url, item.author, item.published].some(field => field.toLowerCase().includes(needle))
            && !mask(String(row.body)).toLowerCase().includes(needle)) continue;
        items.push(item);
        if (items.length === limit) break;
      }
      return items;
    },
    duplicate(library: string, agentId: string | null, identity: string | readonly string[]) {
      if (typeof identity !== 'string') {
        for (const row of duplicateFiles.iterate({ library, agent: agentId, hashes: JSON.stringify(identity) })) {
          if (!String(row.text).trim()) return String(row.id);
        }
        return undefined;
      }
      const row = duplicate.get({ library, agent: agentId, identity });
      return row && String(row.id);
    },
    append(library: string, page: SourceSnapshot, identity: string, owner: string, agentId: string | null) {
      const { id, version, title, url, author, published, text, collectedAt } = page;
      if (version === 1) create.run(library, id);
      else if (!advance.run(version, library, id, version - 1).changes) throw new Error('Invalid source version.');
      append.run(library, id, version, identity, title, url, author, published, text, collectedAt, owner, agentId);
      index(library, page);
    },
    access(library: string, id: string, agentId: string): EffectiveAccess {
      const row = access.get(library, id, agentId);
      return row ? permission(row) : 'none';
    },
    grants(library: string, id: string) {
      return grants.all(library, id).map(row => ({ agentId: String(row.agent_id), access: permission(row) }));
    },
    grantsFor(library: string, agent: string) {
      return grantsFor.all(library, agent).map(row => ({
        id: String(row.source_id), title: String(row.title), access: permission(row),
      }));
    },
    grant(library: string, id: string, agentId: string, value: EffectiveAccess) {
      if (value === 'none') revoke.run(library, id, agentId);
      else grant.run(library, id, agentId, value);
    },
    version(library: string) {
      const row = state.get(library);
      if (!row) throw new Error('Missing library.');
      return Number(row.source_version);
    },
    documentIds(library: string, id: string) {
      return documents.all(library, id).map(row => String(row.document_id));
    },
    sourceIds(library: string, documentId: string) {
      return sources.all(library, documentId).map(row => String(row.source_id));
    },
    linkedSummaries(library: string, document: string, agent: string | null) {
      return linkedSummaries.all({ library, document, agent }).map(summary);
    },
    associate(library: string, id: string, documentId: string, linked: boolean) {
      if (trashed.get(library, documentId)) throw new Error('Missing document');
      if (linked) attach.run(library, id, documentId);
      else detach.run(library, id, documentId);
    },
    citations(library: string, documentId: string, version: number) {
      return trashed.get(library, documentId) ? [] : citations(library, documentId, version);
    },
    cite(library: string, documentId: string, version: number, items: Citation[], dropped?: string) {
      if (trashed.get(library, documentId)) throw new Error('Missing document');
      for (const [ordinal, item] of items.entries()) {
        cite.run(library, documentId, version, ordinal, item.sourceId, item.snapshot, item.locator, item.quote ?? null);
      }
      // No insert trigger can observe a source disappearing from the new revision.
      if (dropped) db.prepare('UPDATE libraries SET source_version=source_version+1 WHERE id=?').run(library);
    },
  };
}
