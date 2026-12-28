import { closeSync, lstatSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { databaseFile } from './schema.js';
import { Database } from './sqlite.js';

const marker = 0x50524d54; // PRMT. Never put maintenance locks in the knowledge database.

// Only the worker uses this file. Exclusive mode keeps the process lock across
// short commits, so an interrupted task can be detected on the next startup.
export function withMaintenanceState<T>(directory: string, scope: string,
    work: (previous: string | undefined, save: (json: string) => void, assertCurrent: () => void) => T): T | undefined {
  databaseFile(directory);
  const file = join(directory, 'maintenance.sqlite');
  const initial = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const entry = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (entry && (!initial || !entry.isFile() || entry.nlink !== 1)) throw new Error('Invalid maintenance state.');
  }
  if (!initial) {
    // Registration alone cannot tell us which copies subsequently failed a
    // restore. Never silently discard that history by creating a new schedule.
    if (lstatSync(join(directory, 'automatic-backups'), { throwIfNoEntry: false })) {
      throw new Error('Missing maintenance history.');
    }
    try { closeSync(openSync(file, 'wx', 0o600)); } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return undefined;
      throw error;
    }
  }
  const original = initial ?? lstatSync(file, { bigint: true });
  function assertCurrent() {
    const entry = lstatSync(file, { bigint: true });
    if (!entry.isFile() || entry.nlink !== 1n || entry.dev !== original.dev || entry.ino !== original.ino) {
      throw new Error('Maintenance state changed.');
    }
  }
  assertCurrent();
  const db = new Database(file);
  try {
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
    } catch (error) {
      if (error instanceof Error && 'errcode' in error && error.errcode === 5) return undefined;
      throw error;
    }
    const id = db.prepare('PRAGMA application_id').get()?.application_id;
    if (!initial && id === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
      db.exec(`PRAGMA application_id=${marker};
        CREATE TABLE schedule (scope TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT`);
    } else if (id !== marker) throw new Error('Invalid maintenance state.');
    db.exec('COMMIT');
    const row = db.prepare('SELECT state FROM schedule WHERE scope=?').get(scope);
    const put = db.prepare('INSERT INTO schedule VALUES (?,?) ON CONFLICT(scope) DO UPDATE SET state=excluded.state');
    assertCurrent();
    return work(row ? String(row.state) : undefined, json => {
      assertCurrent();
      put.run(scope, json);
    }, assertCurrent);
  } finally {
    db.close();
  }
}
