import { afterEach, expect, test, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../../packages/database/src/sqlite.js';
import { writer } from '../../packages/database/src/transaction.js';
import { restoreReservation, schemaVersion } from '../../packages/database/src/schema.js';
import { backupStorage, openStorage, upgradeStorage } from '../../packages/database/src/index.js';

const scratch: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'prism-sqlite-'));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('automatic rollback on SQLITE_FULL preserves the first error and leaves the writer usable', () => {
  const db = new Database(':memory:');
  try {
    const write = writer(db);
    db.exec('CREATE TABLE sample(value BLOB); PRAGMA max_page_count=2');
    const count = () => db.prepare('SELECT count(*) AS n FROM sample').get()?.n;
    expect(() => write(() => {
      db.exec('INSERT INTO sample VALUES(zeroblob(10))');
      db.exec('INSERT INTO sample VALUES(zeroblob(131072))');
    })).toThrow(expect.objectContaining({ errcode: 13 }));
    expect(db.isTransaction).toBe(false);
    expect(count()).toBe(0);
    write(() => db.exec('INSERT INTO sample VALUES(zeroblob(10))'));
    expect(count()).toBe(1);
  } finally {
    db.close();
  }
});

test('a second failure during rollback preserves both exceptions in operation order', () => {
  const db = new Database(':memory:');
  const first = new Error('write failed');
  const second = new Error('rollback failed');
  const execute = db.exec.bind(db);
  const spy = vi.spyOn(db, 'exec').mockImplementation(sql => {
    if (sql === 'ROLLBACK') throw second;
    execute(sql);
  });
  try {
    expect(() => writer(db)(() => { throw first; })).toThrow(expect.objectContaining({ errors: [first, second] }));
    expect(db.isOpen).toBe(false);
  } finally {
    spy.mockRestore();
    if (db.isOpen) db.close();
  }
});

test('a failed rollback retires the service connection and releases its write lock without publishing partial rows', () => {
  const dir = tempDir();
  const storage = openStorage(dir);
  const execute = Database.prototype.exec;
  const spy = vi.spyOn(Database.prototype, 'exec').mockImplementation(function (this: Database, sql) {
    if (sql === 'ROLLBACK') throw new Error('injected rollback failure');
    execute.call(this, sql);
  });
  try {
    expect(() => storage.auth.transaction(() => {
      storage.auth.createOwner('partial', 'Incomplete', 'disabled');
      throw new Error('injected write failure');
    })).toThrow(AggregateError);
    expect(storage.check()).toBe(false);
    expect(() => storage.auth.owner()).toThrow();
    const reopened = openStorage(dir, { create: false });
    try {
      expect(reopened.auth.owner()).toBeUndefined();
      reopened.auth.transaction(() => reopened.auth.createOwner('committed', 'Saved', 'disabled'));
      expect(reopened.auth.owner()?.id).toBe('committed');
    } finally {
      reopened.close();
    }
  } finally {
    spy.mockRestore();
    storage.close();
  }
});

test('initialization is persistent, restart-safe, and closes the connection', () => {
  const dir = tempDir();
  const storage = openStorage(dir);
  expect(storage.check()).toBe(true);
  storage.close();
  expect(storage.check()).toBe(false);
  storage.close();
  openStorage(dir).close();
  const db = new Database(join(dir, 'prism.db'), { readOnly: true });
  try {
    expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
    expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all())
      .toEqual(Array.from({ length: schemaVersion }, (_, i) => ({ version: i + 1 })));
  } finally {
    db.close();
  }
});

test('startup never initializes a backup, a partial instance or an existing empty database', () => {
  const root = tempDir();
  const live = openStorage(join(root, 'live'));
  live.auth.createOwner('owner', 'Tester', 'disabled');
  live.close();
  const backup = backupStorage(join(root, 'live'));
  const files = readdirSync(backup);
  const snapshot = readFileSync(join(backup, 'snapshot.sqlite'));
  expect(() => openStorage(backup).close()).toThrow(/backup/i);
  expect(readdirSync(backup)).toEqual(files);
  expect(readFileSync(join(backup, 'snapshot.sqlite'))).toEqual(snapshot);
  for (const name of ['snapshot.sqlite', 'sha256', 'incoming.sqlite', 'prism.db-wal', 'prism.db-shm', 'prism.db-journal',
    'attachments', 'backups', 'automatic-backups', 'maintenance.sqlite', 'maintenance.sqlite-journal',
    'maintenance.sqlite-wal', 'maintenance.sqlite-shm']) {
    const dir = tempDir();
    if (name === 'attachments' || name === 'backups') mkdirSync(join(dir, name));
    else writeFileSync(join(dir, name), 'preserve');
    expect(() => openStorage(dir).close()).toThrow(/backup|incomplete/i);
    expect(readdirSync(dir)).toEqual([name]);
  }
  const empty = tempDir();
  const file = join(empty, 'prism.db');
  writeFileSync(file, '');
  expect(() => openStorage(empty).close()).toThrow(/empty|unsupported schema/i);
  expect(readFileSync(file).length).toBe(0);
  expect(readdirSync(empty)).toEqual(['prism.db']);
  // Even a valid SQLite header must not turn an unrelated schema-less file into a Prism instance.
  const db = new Database(file);
  db.exec('VACUUM');
  db.close();
  const before = readFileSync(file);
  expect(before.length).toBeGreaterThan(0);
  expect(() => openStorage(empty).close()).toThrow(/unsupported schema/);
  expect(readFileSync(file)).toEqual(before);
});

function schemaOne(dir: string) {
  const db = new Database(join(dir, 'prism.db'));
  db.exec(`
    PRAGMA application_id = 0x5052534d;
    PRAGMA user_version = 1;
    CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
    INSERT INTO schema_migrations VALUES (1, 'initial');
  `);
  return db;
}

test('a failed sibling reservation cannot block a live library under a read-only parent', () => {
  const parent = tempDir();
  const original = join(parent, 'Atlas');
  const sibling = join(parent, 'atlas');
  const storage = openStorage(original);
  storage.auth.createOwner('owner', 'Tester', 'disabled');
  storage.close();
  // Simulate a failed marker write. On a case-sensitive filesystem the empty
  // destination is distinct from the library. Test the reservation on both.
  if (!existsSync(sibling)) mkdirSync(sibling);
  mkdirSync(restoreReservation(sibling));
  chmodSync(parent, 0o500);
  try {
    for (const create of [true, false]) {
      const reopened = openStorage(original, { create });
      try {
        expect(reopened.auth.owner()?.id).toBe('owner');
      } finally {
        reopened.close();
      }
    }
    if (!existsSync(join(sibling, 'prism.db'))) expect(() => openStorage(sibling)).toThrow(/Incomplete restore/);
    writeFileSync(join(original, 'restoring.sqlite'), '');
    expect(() => openStorage(original)).toThrow(/Incomplete restore/);
  } finally {
    chmodSync(parent, 0o700);
  }
});

test('upgrades the service baseline once without overwriting migration history', () => {
  const dir = tempDir();
  schemaOne(dir).close();
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  expect(upgradeStorage(dir)).toBeTruthy();
  expect(upgradeStorage(dir)).toBeUndefined();
  openStorage(dir).close();
  openStorage(dir).close();
  const db = new Database(join(dir, 'prism.db'), { readOnly: true });
  try {
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(schemaVersion);
    expect(db.prepare('SELECT applied_at FROM schema_migrations WHERE version = 1').get()?.applied_at).toBe('initial');
    expect(db.prepare('SELECT * FROM users').all()).toEqual([]);
  } finally {
    db.close();
  }
});

test('rolls back an incomplete migration and refuses inconsistent history', () => {
  const dir = tempDir();
  const db = schemaOne(dir);
  try {
    db.exec('CREATE TABLE web_sessions (id INTEGER)');
    expect(() => upgradeStorage(dir)).toThrow(/already exists/);
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'users'").get()).toBeUndefined();
    db.exec('DELETE FROM schema_migrations');
    expect(() => openStorage(dir)).toThrow(/migration history/);
  } finally {
    db.close();
  }
});

test('never adopts the desktop data directory', () => {
  const dir = tempDir();
  writeFileSync(join(dir, 'data.db'), 'desktop marker');
  expect(() => openStorage(dir)).toThrow(/dedicated/);
  expect(existsSync(join(dir, 'prism.db'))).toBe(false);
  expect(readFileSync(join(dir, 'data.db'), 'utf8')).toBe('desktop marker');
});

test('rejects an unrelated SQLite file without changing it', () => {
  const dir = tempDir();
  const file = join(dir, 'prism.db');
  const db = new Database(file);
  db.exec('CREATE TABLE unrelated (name TEXT)');
  db.close();
  const original = readFileSync(file);
  expect(() => openStorage(dir)).toThrow(/unsupported schema/);
  expect(readFileSync(file)).toEqual(original);
});

test('refuses to downgrade a newer schema', () => {
  const dir = tempDir();
  openStorage(dir).close();
  const db = new Database(join(dir, 'prism.db'));
  db.exec('PRAGMA user_version = 99');
  db.close();
  expect(() => openStorage(dir)).toThrow(/unsupported schema/);
});

test('does not follow a database symlink', () => {
  const dir = tempDir();
  const other = join(tempDir(), 'data.db');
  symlinkSync(other, join(dir, 'prism.db'));
  expect(() => openStorage(dir)).toThrow(/dedicated/);
  expect(existsSync(other)).toBe(false);
});
