import { filterDocumentTargets } from '@prism/contracts';
import { pageMetadata, templateStore } from './templates.js';
import type { SQLOutputValue } from 'node:sqlite';
import type { Database } from './sqlite.js';
import { snapshot, writer } from './transaction.js';
import { treeStore } from './tree.js';
import { referenceStore } from './references.js';
import { sourceStore } from './sources.js';
import { attachmentStore } from './attachments.js';
import { attachmentInventory } from './attachment-inventory.js';
import { trashStore } from './trash.js';
import { searchIndex, searchWriter } from './search.js';
import { skillStore } from './skills.js';
import { deliveryStore } from './delivery.js';
import { reviewStore, revisionAuthor } from './reviews.js';

export function createDocumentTables(db: Database) {
  db.exec(`
    CREATE TABLE libraries (
      id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
      owner_id TEXT NOT NULL UNIQUE REFERENCES users(id),
      UNIQUE(id, owner_id)
    ) STRICT;
    INSERT INTO libraries(owner_id) SELECT id FROM users;
    CREATE TRIGGER user_library AFTER INSERT ON users BEGIN
      INSERT INTO libraries(owner_id) VALUES (NEW.id);
    END;

    CREATE TABLE documents (
      seq INTEGER PRIMARY KEY,
      library_id TEXT NOT NULL REFERENCES libraries(id),
      id TEXT NOT NULL,
      parent_id TEXT,
      access TEXT NOT NULL CHECK (
        (parent_id IS NULL AND access = 'private') OR (parent_id IS NOT NULL AND access = 'inherit')
      ),
      created_at INTEGER NOT NULL,
      current_version INTEGER NOT NULL CHECK(current_version > 0),
      UNIQUE(library_id, id),
      FOREIGN KEY(library_id, parent_id) REFERENCES documents(library_id, id),
      FOREIGN KEY(library_id, id, current_version)
        REFERENCES revisions(library_id, document_id, version) DEFERRABLE INITIALLY DEFERRED
    ) STRICT;
    CREATE INDEX children ON documents(library_id, parent_id, seq);
    CREATE TRIGGER existing_parent BEFORE INSERT ON documents
      WHEN NEW.parent_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM documents WHERE library_id = NEW.library_id AND id = NEW.parent_id
      ) BEGIN SELECT RAISE(ABORT, 'missing parent'); END;
    -- The first release supports only creation under an existing parent, never reparenting.
    CREATE TRIGGER fixed_parent BEFORE UPDATE OF parent_id, library_id, id ON documents
      BEGIN SELECT RAISE(ABORT, 'immutable document path'); END;

    CREATE TABLE revisions (
      library_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK(version > 0),
      title TEXT NOT NULL CHECK(length(title) > 0),
      markdown TEXT NOT NULL,
      author_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      request_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      PRIMARY KEY(library_id, document_id, version),
      UNIQUE(library_id, request_id),
      FOREIGN KEY(library_id, document_id) REFERENCES documents(library_id, id),
      FOREIGN KEY(library_id, author_id) REFERENCES libraries(id, owner_id)
    ) STRICT;
  `);
}

export function createRevisionRestores(db: Database) {
  db.exec(`
    CREATE TABLE revision_restores (
      library_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      source_version INTEGER NOT NULL CHECK (source_version > 0 AND source_version < version),
      reason TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (library_id, document_id, version),
      FOREIGN KEY (library_id, document_id, version)
        REFERENCES revisions(library_id, document_id, version),
      FOREIGN KEY (library_id, document_id, source_version)
        REFERENCES revisions(library_id, document_id, version)
    ) STRICT;
  `);
}

type Row = Record<string, SQLOutputValue>;
function summary(row: Row) {
  return {
    id: String(row.id), parentId: row.parent_id === null ? null : String(row.parent_id),
    title: String(row.title), version: Number(row.version),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}
function page(row: Row) {
  return { ...summary(row), markdown: String(row.markdown), ...revisionAuthor(row), ...pageMetadata(row) };
}

export function documentStore(db: Database, directory?: string) {
  const indexing = searchWriter(db);
  const attachments = attachmentStore(db, directory);
  const reviews = reviewStore(db);
  const fields = 'd.id, d.parent_id, d.created_at, r.title, r.version, r.updated_at';
  const join = 'FROM live_documents d JOIN revisions r ON r.library_id=d.library_id AND r.document_id=d.id';
  const lookup = db.prepare(`SELECT ${fields}, r.markdown, r.author_id, r.agent_id, a.name AS agent_name,
      m.tags, m.properties, m.template_id, m.template_version, c.confirmed_at ${join}
    LEFT JOIN revision_confirmations c ON c.library_id=r.library_id AND c.document_id=r.document_id AND c.version=r.version
    LEFT JOIN revision_metadata m ON m.library_id=r.library_id AND m.document_id=r.document_id AND m.version=r.version
    LEFT JOIN agent_connections a ON a.library_id=r.library_id AND a.id=r.agent_id
    WHERE d.library_id=? AND d.id=? AND r.version=coalesce(?, d.current_version)`);
  // The caller appends the target and records its source in the same write transaction.
  const recordRestore = db.prepare(`INSERT INTO revision_restores (library_id, document_id, version, source_version, reason)
    SELECT r.library_id, r.document_id, r.version, s.version, $reason FROM revisions r
    JOIN revisions s ON s.library_id=r.library_id AND s.document_id=r.document_id AND s.version=$sourceVersion
    WHERE r.library_id=$library AND r.document_id=$id AND r.version=$version
      AND r.title=s.title AND r.markdown=s.markdown`);
  const list = db.prepare(`SELECT ${fields},
    EXISTS(SELECT 1 FROM live_documents sub WHERE sub.library_id=d.library_id AND sub.parent_id=d.id) has_children
    ${join} WHERE d.library_id=? AND d.parent_id IS ? AND r.version=d.current_version
    AND d.seq > coalesce((SELECT seq FROM live_documents WHERE library_id=? AND id=?),0)
    ORDER BY d.seq LIMIT ?`);
  const ownerLibrary = db.prepare('SELECT id FROM libraries WHERE owner_id=?');
  // Drive the revision lookup from the short chain. Otherwise SQLite can scan
  // the entire library's revisions_by_time index to return a single breadcrumb.
  const lineage = db.prepare(`WITH RECURSIVE chain(id,parent_id,version) AS (
    SELECT id,parent_id,current_version FROM live_documents WHERE library_id=$library AND id=$parent
    UNION
    SELECT d.id,d.parent_id,d.current_version FROM chain c
      JOIN live_documents d ON d.library_id=$library AND d.id=c.parent_id
  ) SELECT c.id,c.parent_id,r.title FROM chain c CROSS JOIN revisions r
    ON r.library_id=$library AND r.document_id=c.id AND r.version=c.version`);
  // Fetch content only from the IDs resolved by the core permission projection.
  const permitted = `FROM json_each($ids) visible
    CROSS JOIN live_documents d ON d.library_id=$library AND d.id=visible.value
    JOIN revisions r ON r.library_id=d.library_id AND r.document_id=d.id AND r.version=d.current_version`;
  const summaries = db.prepare(`SELECT ${fields} ${permitted} ORDER BY d.seq`);
  db.function('prism_search_text', { deterministic: true }, source => filterDocumentTargets(String(source)));
  const search = db.prepare(`
    SELECT d.id, prism_search_text(r.title) AS title, r.version,
      substr(prism_search_text(r.markdown), max(1, instr(lower(prism_search_text(r.markdown)), lower($query)) - 50),
        max(180, 50 + length($query))) snippet
    ${permitted}
    WHERE (instr(lower(prism_search_text(r.title)), lower($query)) OR instr(lower(prism_search_text(r.markdown)), lower($query)))
      AND d.seq > coalesce((SELECT seq FROM live_documents WHERE library_id=$library AND id=$cursor),0)
    ORDER BY d.seq LIMIT $limit`);
  const replay = db.prepare('SELECT document_id, version, fingerprint FROM revisions WHERE library_id=? AND request_id=?');
  return {
    transaction: writer(db),
    snapshot: snapshot(db),
    inTransaction: () => db.isTransaction,
    tree: treeStore(db),
    trash: trashStore(db),
    references: referenceStore(db),
    searchIndex: searchIndex(db),
    skills: skillStore(db),
    sources: sourceStore(db, indexing.source),
    attachments,
    inventory: attachmentInventory(db, directory),
    delivery: deliveryStore(db, attachments.read),
    reviews,
    templates: templateStore(db, indexing.metadata),
    library(owner: string) {
      const row = ownerLibrary.get(owner);
      return row && String(row.id);
    },
    ancestors(library: string, parent: string) {
      const chain = new Map(lineage.all({ library, parent }).map(row => [String(row.id), row]));
      const path = [];
      let id: string | null = parent;
      while (id !== null) {
        const row = chain.get(id);
        if (!row || path.length >= chain.size) throw new Error('Invalid document hierarchy.');
        path.push({ id, title: String(row.title) });
        id = row.parent_id === null ? null : String(row.parent_id);
      }
      return path.reverse();
    },
    summaries(library: string, ids: string[]) {
      return summaries.all({ library, ids: JSON.stringify(ids) }).map(summary);
    },
    search(library: string, ids: string[], query: string, cursor: string | null, limit: number) {
      return search.all({ library, ids: JSON.stringify(ids), query, cursor, limit }).map(row => ({
        documentId: String(row.id), title: String(row.title), revision: Number(row.version), snippet: String(row.snippet),
      }));
    },
    read(library: string, id: string, version?: number) {
      const row = lookup.get(library, id, version ?? null);
      return row && page(row);
    },
    history: reviews.history,
    recordRestore(library: string, id: string, version: number, sourceVersion: number, reason: string) {
      if (!recordRestore.run({ library, id, version, sourceVersion, reason }).changes) {
        throw new Error('Restored revision must match its source.');
      }
    },
    children(library: string, parent: string | null, after: string | null, limit: number) {
      return list.all(library, parent, library, after, limit)
        .map(row => ({ ...summary(row), hasChildren: Boolean(row.has_children) }));
    },
    replay(library: string, request: string) {
      const row = replay.get(library, request);
      return row && { id: String(row.document_id), version: Number(row.version), fingerprint: String(row.fingerprint) };
    },
    append(library: string, value: ReturnType<typeof page>, request: string, fingerprint: string, owner: string, agent: string | null) {
      const { id, parentId, title, markdown, createdAt, updatedAt, version } = value;
      if (version === 1) {
        db.prepare(`INSERT INTO documents (library_id, id, parent_id, access, created_at, current_version)
          VALUES (?, ?, ?, ?, ?, 1)`).run(library, id, parentId, parentId ? 'inherit' : 'private', createdAt);
      } else {
        const result = db.prepare(`UPDATE documents SET current_version=?
          WHERE library_id=? AND id=? AND current_version=?`).run(version, library, id, version - 1);
        if (result.changes !== 1) throw new Error('Invalid revision sequence');
      }
      db.prepare(`INSERT INTO revisions
        (library_id, document_id, version, title, markdown, author_id, agent_id, updated_at, request_id, fingerprint)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(library, id, version, title, markdown, owner, agent, updatedAt, request, fingerprint);
      indexing.document(library, value);
    },
  };
}
