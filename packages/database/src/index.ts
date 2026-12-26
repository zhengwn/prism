import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// The server owns a separate file format. Never migrate a desktop database in place.
const applicationId = 0x5052534d; // PRSM
const schemaVersion = 1;

function initialize(db: DatabaseSync) {
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE');
  try {
    const id = db.prepare('PRAGMA application_id').get()?.application_id;
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (id === 0 && version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
      db.exec(`
        CREATE TABLE schema_migrations (
          version INTEGER PRIMARY KEY,
          applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        ) STRICT;
        INSERT INTO schema_migrations (version) VALUES (1);
        PRAGMA application_id = ${applicationId};
        PRAGMA user_version = 1;
      `);
    } else if (id !== applicationId || version !== schemaVersion) {
      throw new Error('Unrecognized Prism server database or unsupported schema. Refusing to migrate.');
    }
    if (db.prepare('SELECT max(version) AS version FROM schema_migrations').get()?.version !== schemaVersion) {
      throw new Error('Inconsistent Prism schema migration history.');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function openStorage(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'prism.db');
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (existsSync(join(directory, 'data.db')) || (entry && !entry.isFile())) {
    throw new Error('Use a dedicated Prism server data directory, separate from desktop data.');
  }
  const db = new DatabaseSync(file);
  try {
    initialize(db);
    if (db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') {
      throw new Error('Prism requires SQLite WAL on local persistent storage.');
    }
    const probe = db.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1');
    let closed = false;
    return {
      check() {
        if (closed) return false;
        try {
          return probe.get()?.version === schemaVersion;
        } catch {
          return false;
        }
      },
      close() {
        if (!closed) db.close();
        closed = true;
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
