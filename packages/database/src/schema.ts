import { existsSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createAuthTables } from './auth.js';
import { createDocumentTables } from './documents.js';

const applicationId = 0x5052534d; // PRSM
export const schemaVersion = 3;

export function databaseFile(directory: string, required = true) {
  const file = join(directory, 'prism.db');
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (existsSync(join(directory, 'data.db')) || (entry && !entry.isFile())) {
    throw new Error('Use a dedicated Prism server data directory, separate from desktop data.');
  }
  if (required && !entry) throw new Error('Service database does not exist.');
  return file;
}

export function inspectSchema(db: DatabaseSync, allowEmpty = false) {
  const id = db.prepare('PRAGMA application_id').get()?.application_id;
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  if (allowEmpty && id === 0 && version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
    return 0;
  }
  if (id !== applicationId || typeof version !== 'number' || version < 1 || version > schemaVersion) {
    throw new Error('Unrecognized Prism server database or unsupported schema. Refusing to migrate.');
  }
  const history = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
  if (history.length !== version || history.some((row, i) => row.version !== i + 1)) {
    throw new Error('Inconsistent Prism schema migration history.');
  }
  return version;
}

export function migrate(db: DatabaseSync, from: number) {
  if (from === 0) {
    db.exec(`CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    PRAGMA application_id = ${applicationId};
    INSERT INTO schema_migrations(version) VALUES (1)`);
  }
  if (from < 2) {
    createAuthTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (2)');
  }
  if (from < 3) {
    createDocumentTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (3)');
  }
  db.exec(`PRAGMA user_version = ${schemaVersion}`);
}
