import { closeSync, existsSync, mkdirSync, mkdtempDisposableSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from './sqlite.js';
import { authStore } from './auth.js';
import { agentStore } from './agents.js';
import { documentStore } from './documents.js';
import { oauthStore } from './oauth.js';
import { assertNotRestoring, databaseFile, inspectSchema, migrate, schemaVersion } from './schema.js';
import { writer } from './transaction.js';

export {
  backupStorage, createCheckedBackup, inspectStorage, InspectionError, rebuildSearchIndex,
  rehearseBackup, restoreStorage, storageFootprint, upgradeStorage,
} from './maintenance.js';
export type OAuthStore = ReturnType<typeof oauthStore>;
export { withMaintenanceState } from './maintenance-state.js';
export type { DeliveryStore } from './delivery.js';
export { ExportGenerationChanged } from './delivery.js';

export function openStorage(directory: string, { create = true } = {}) {
  if (create) {
    assertNotRestoring(directory);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  // Recheck the reservation after mkdir in case a concurrent restore won the name.
  const file = databaseFile(directory, !create);
  // Only the process that created this file may initialize an empty schema.
  const fresh = create && !existsSync(file);
  if (fresh) closeSync(openSync(file, 'wx', 0o600));
  return initialize(new Database(file), directory, fresh);
}

export function openMemoryStorage() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'prism-memory-'));
  try {
    return initialize(new Database(':memory:'), temp.path, true, () => temp.remove());
  } catch (error) {
    temp.remove();
    throw error;
  }
}

function initialize(db: Database, directory: string, fresh: boolean, cleanup?: () => void) {
  const temporary = Boolean(cleanup);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
    writer(db)(() => {
      const version = inspectSchema(db, fresh);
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
        if (closed || !db.isOpen) return false;
        try {
          return probe.get()?.version === schemaVersion;
        } catch {
          return false;
        }
      },
      close() {
        if (closed) return;
        if (db.isOpen) db.close();
        closed = true;
        cleanup?.();
      },
    };
  } catch (error) {
    if (db.isOpen) db.close();
    throw error;
  }
}
