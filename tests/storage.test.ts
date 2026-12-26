import { afterEach, expect, test } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStorage } from '../packages/database/src/index.js';

const scratch: string[] = [];
function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'prism-sqlite-'));
  scratch.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test('initialization is persistent, restart-safe, and closes the connection', () => {
  const dir = tempDir();
  const storage = openStorage(dir);
  expect(storage.check()).toBe(true);
  storage.close();
  expect(storage.check()).toBe(false);
  storage.close();
  openStorage(dir).close();
  const db = new DatabaseSync(join(dir, 'prism.db'), { readOnly: true });
  try {
    expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
    expect(db.prepare('SELECT version FROM schema_migrations').all()).toEqual([{version: 1}]);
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
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE unrelated (name TEXT)');
  db.close();
  const original = readFileSync(file);
  expect(() => openStorage(dir)).toThrow(/unsupported schema/);
  expect(readFileSync(file)).toEqual(original);
});

test('refuses to downgrade a newer schema', () => {
  const dir = tempDir();
  openStorage(dir).close();
  const db = new DatabaseSync(join(dir, 'prism.db'));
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
