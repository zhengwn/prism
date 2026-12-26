import type { SQLOutputValue } from 'node:sqlite';
import type { Database } from './sqlite.js';
import { writer } from './transaction.js';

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

type Row = Record<string, SQLOutputValue>;
function summary(row: Row) {
  return {
    id: String(row.id), parentId: row.parent_id === null ? null : String(row.parent_id),
    title: String(row.title), version: Number(row.version),
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}
function page(row: Row) {
  return { ...summary(row), markdown: String(row.markdown), authorId: String(row.author_id) };
}

export function documentStore(db: Database) {
  const fields = 'd.id, d.parent_id, d.created_at, r.title, r.version, r.updated_at';
  const join = 'FROM documents d JOIN revisions r ON r.library_id=d.library_id AND r.document_id=d.id';
  const lookup = db.prepare(`SELECT ${fields}, r.markdown, r.author_id ${join}
    WHERE d.library_id=? AND d.id=? AND r.version=coalesce(?, d.current_version)`);
  const list = db.prepare(`SELECT ${fields},
    EXISTS(SELECT 1 FROM documents sub WHERE sub.library_id=d.library_id AND sub.parent_id=d.id) has_children
    ${join} WHERE d.library_id=? AND d.parent_id IS ? AND r.version=d.current_version
    AND d.seq > coalesce((SELECT seq FROM documents WHERE library_id=? AND id=?),0)
    ORDER BY d.seq LIMIT ?`);
  const ownerLibrary = db.prepare('SELECT id FROM libraries WHERE owner_id=?');
  const replay = db.prepare('SELECT document_id, version, fingerprint FROM revisions WHERE library_id=? AND request_id=?');
  return {
    transaction: writer(db),
    library(owner: string) {
      const row = ownerLibrary.get(owner);
      return row && String(row.id);
    },
    read(library: string, id: string, version?: number) {
      const row = lookup.get(library, id, version ?? null);
      return row && page(row);
    },
    children(library: string, parent: string | null, after: string | null, limit: number) {
      return list.all(library, parent, library, after, limit)
        .map(row => ({ ...summary(row), hasChildren: Boolean(row.has_children) }));
    },
    replay(library: string, request: string) {
      const row = replay.get(library, request);
      return row && { id: String(row.document_id), version: Number(row.version), fingerprint: String(row.fingerprint) };
    },
    append(library: string, value: ReturnType<typeof page>, request: string, fingerprint: string) {
      const { id, parentId, title, markdown, createdAt, updatedAt, version, authorId } = value;
      if (version === 1) {
        db.prepare(`INSERT INTO documents (library_id, id, parent_id, access, created_at, current_version)
          VALUES (?, ?, ?, ?, ?, 1)`).run(library, id, parentId, parentId ? 'inherit' : 'private', createdAt);
      } else {
        const result = db.prepare(`UPDATE documents SET current_version=?
          WHERE library_id=? AND id=? AND current_version=?`).run(version, library, id, version - 1);
        if (result.changes !== 1) throw new Error('Invalid revision sequence');
      }
      db.prepare(`INSERT INTO revisions
        (library_id, document_id, version, title, markdown, author_id, updated_at, request_id, fingerprint)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(library, id, version, title, markdown, authorId, updatedAt, request, fingerprint);
    },
  };
}
