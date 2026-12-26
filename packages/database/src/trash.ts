import type { Database } from './sqlite.js';

export function createTrashTables(db: Database) {
  db.exec(`
    CREATE TABLE trash_batches (
      library_id TEXT NOT NULL,
      root_id TEXT NOT NULL,
      deleted_at INTEGER NOT NULL CHECK (deleted_at >= 0),
      PRIMARY KEY (library_id, root_id),
      FOREIGN KEY (library_id, root_id) REFERENCES documents(library_id, id)
    ) STRICT;
    CREATE TABLE trash_members (
      library_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      root_id TEXT NOT NULL,
      PRIMARY KEY (library_id, document_id),
      FOREIGN KEY (library_id, document_id) REFERENCES documents(library_id, id),
      FOREIGN KEY (library_id, root_id) REFERENCES trash_batches(library_id, root_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX trash_by_batch ON trash_members(library_id, root_id);

    CREATE VIEW live_documents AS
      SELECT d.* FROM documents d WHERE NOT EXISTS (
        SELECT 1 FROM trash_members t WHERE t.library_id=d.library_id AND t.document_id=d.id
      );

    -- Traverse live edges only. An earlier independent removal remains its own batch.
    CREATE TRIGGER freeze_trashed_branch AFTER INSERT ON trash_batches BEGIN
      INSERT INTO trash_members(library_id, document_id, root_id)
        WITH RECURSIVE branch(id) AS (
          SELECT NEW.root_id
          UNION
          SELECT d.id FROM live_documents d JOIN branch p ON d.parent_id=p.id
            WHERE d.library_id=NEW.library_id
        )
        SELECT NEW.library_id, id, NEW.root_id FROM branch;
      UPDATE libraries SET tree_version=tree_version+1, source_version=source_version+1 WHERE id=NEW.library_id;
    END;
    CREATE TRIGGER require_live_parent BEFORE DELETE ON trash_batches
      WHEN EXISTS (SELECT 1 FROM documents d JOIN trash_members p
        ON p.library_id=d.library_id AND p.document_id=d.parent_id
        WHERE d.library_id=OLD.library_id AND d.id=OLD.root_id)
      BEGIN SELECT RAISE(ABORT, 'restore parent first'); END;
    CREATE TRIGGER restore_trashed_branch AFTER DELETE ON trash_batches BEGIN
      UPDATE libraries SET tree_version=tree_version+1, source_version=source_version+1 WHERE id=OLD.library_id;
    END;

    CREATE TRIGGER immutable_trash_members BEFORE UPDATE ON trash_members
      BEGIN SELECT RAISE(ABORT, 'immutable trash membership'); END;
    CREATE TRIGGER restore_whole_batch BEFORE DELETE ON trash_members
      WHEN EXISTS (SELECT 1 FROM trash_batches WHERE library_id=OLD.library_id AND root_id=OLD.root_id)
      BEGIN SELECT RAISE(ABORT, 'restore a whole batch'); END;
    CREATE TRIGGER require_live_document BEFORE UPDATE ON documents
      WHEN EXISTS (SELECT 1 FROM trash_members WHERE library_id=OLD.library_id AND document_id=OLD.id)
      BEGIN SELECT RAISE(ABORT, 'document in trash'); END;
    CREATE TRIGGER live_parent_on_insert BEFORE INSERT ON documents
      WHEN EXISTS (SELECT 1 FROM trash_members WHERE library_id=NEW.library_id AND document_id=NEW.parent_id)
      BEGIN SELECT RAISE(ABORT, 'parent in trash'); END;
    CREATE TRIGGER live_parent_on_move BEFORE UPDATE OF parent_id ON documents
      WHEN EXISTS (SELECT 1 FROM trash_members WHERE library_id=NEW.library_id AND document_id=NEW.parent_id)
      BEGIN SELECT RAISE(ABORT, 'parent in trash'); END;
  `);
}

// The full physical tree has already passed the no-cycle and foreign key checks.
// A batch must contain its root and every member's path up to that root.
export function verifyTrash(db: Database) {
  if (db.prepare(`
    SELECT 1 FROM trash_batches b WHERE NOT EXISTS (
      SELECT 1 FROM trash_members m WHERE m.library_id=b.library_id
        AND m.document_id=b.root_id AND m.root_id=b.root_id
    )
    UNION ALL
    SELECT 1 FROM documents d LEFT JOIN trash_members m ON m.library_id=d.library_id AND m.document_id=d.id
      LEFT JOIN trash_members parent ON parent.library_id=d.library_id AND parent.document_id=d.parent_id
    WHERE (m.document_id IS NULL AND parent.document_id IS NOT NULL)
      OR (m.document_id<>m.root_id AND m.root_id IS NOT parent.root_id)
    LIMIT 1
  `).get()) throw new Error('Invalid trash membership.');
}

export function trashStore(db: Database) {
  const roots = db.prepare(`SELECT d.id, d.parent_id, d.current_version, r.title, b.deleted_at,
      (SELECT count(*) FROM trash_members m WHERE m.library_id=b.library_id AND m.root_id=b.root_id) AS members
    FROM trash_batches b JOIN documents d ON d.library_id=b.library_id AND d.id=b.root_id
    JOIN revisions r ON r.library_id=d.library_id AND r.document_id=d.id AND r.version=d.current_version
    WHERE b.library_id=? ORDER BY b.deleted_at DESC, d.seq DESC`);
  const batch = db.prepare('SELECT root_id FROM trash_members WHERE library_id=? AND document_id=?');
  const remove = db.prepare(`INSERT INTO trash_batches(library_id, root_id, deleted_at)
    SELECT library_id, id, ? FROM live_documents WHERE library_id=? AND id=?`);
  const restore = db.prepare('DELETE FROM trash_batches WHERE library_id=? AND root_id=?');
  return {
    list(library: string) {
      return roots.all(library).map(row => ({
        id: String(row.id), title: String(row.title), version: Number(row.current_version),
        parentId: row.parent_id === null ? null : String(row.parent_id),
        deletedAt: Number(row.deleted_at), count: Number(row.members),
      }));
    },
    root(library: string, id: string) {
      const row = batch.get(library, id);
      return row && String(row.root_id);
    },
    move(library: string, id: string, deletedAt: number) {
      if (!remove.run(deletedAt, library, id).changes) throw new Error('Missing active document');
    },
    restore(library: string, id: string) {
      if (!restore.run(library, id).changes) throw new Error('Missing trash root');
    },
  };
}
