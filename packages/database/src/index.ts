import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { authStore } from './auth.js';
import { documentStore } from './documents.js';
import { databaseFile, inspectSchema, migrate, schemaVersion } from './schema.js';
import { writer } from './transaction.js';

export { backupStorage, restoreStorage, upgradeStorage } from './maintenance.js';

export function openStorage(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(databaseFile(directory, false));
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
    writer(db)(() => {
      const version = inspectSchema(db, true);
      if (version === 0) migrate(db, version);
      else if (version !== schemaVersion) throw new Error('Run pnpm db:upgrade before opening this service database.');
    });
    if (db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') {
      throw new Error('Prism requires SQLite WAL on local persistent storage.');
    }
    const probe = db.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1');
    let closed = false;
    return {
      auth: authStore(db),
      documents: documentStore(db),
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
