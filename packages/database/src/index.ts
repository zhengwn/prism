import { existsSync, mkdirSync, mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from './sqlite.js';
import { authStore } from './auth.js';
import { agentStore } from './agents.js';
import { documentStore } from './documents.js';
import { oauthStore } from './oauth.js';
import { databaseFile, inspectSchema, migrate, schemaVersion } from './schema.js';
import { writer } from './transaction.js';

export { backupStorage, rebuildSearchIndex, restoreStorage, upgradeStorage } from './maintenance.js';
export type OAuthStore = ReturnType<typeof oauthStore>;
export type { DeliveryStore } from './delivery.js';

export function openStorage(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (existsSync(join(directory, 'restoring.sqlite'))) throw new Error('Incomplete restore directory.');
  return initialize(new Database(databaseFile(directory, false)), directory);
}

export function openMemoryStorage() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'prism-memory-'));
  try {
    return initialize(new Database(':memory:'), temp.path, () => temp.remove());
  } catch (error) {
    temp.remove();
    throw error;
  }
}

function initialize(db: Database, directory: string, cleanup?: () => void) {
  const temporary = Boolean(cleanup);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
    writer(db)(() => {
      const version = inspectSchema(db, true);
      if (version === 0) migrate(db, version);
      else if (version !== schemaVersion) throw new Error('Run pnpm db:upgrade before opening this service database.');
    });
    if (!temporary && db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') {
      throw new Error('Prism requires SQLite WAL on local persistent storage.');
    }
    const probe = db.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1');
    let closed = false;
    return {
      temporary,
      auth: authStore(db),
      agents: agentStore(db),
      oauth: oauthStore(db),
      documents: documentStore(db, directory),
      check() {
        if (closed) return false;
        try {
          return probe.get()?.version === schemaVersion;
        } catch {
          return false;
        }
      },
      close() {
        if (closed) return;
        db.close();
        closed = true;
        cleanup?.();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
