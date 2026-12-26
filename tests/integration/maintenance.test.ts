import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../../packages/database/src/sqlite.js';
import { expect, onTestFinished, test } from 'vitest';
import { Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { backupStorage, openStorage, restoreStorage, upgradeStorage } from '../../packages/database/src/index.js';
import { createAuthTables } from '../../packages/database/src/auth.js';

function temp() {
  const directory = mkdtempSync(join(tmpdir(), 'prism-restore-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

async function fixture() {
  const dir = temp();
  const storage = openStorage(dir);
  onTestFinished(() => storage.close());
  const auth = new OwnerAuth(storage.auth);
  const login = { username: 'owner', password: randomUUID() };
  const result = await auth.authenticate('setup', { code: auth.issueCode('setup'), ...login });
  if (typeof result === 'string') throw Error(result);
  const user = storage.auth.owner()!.id;
  const pages = new Documents(storage.documents);
  const page = pages.write(user, null, { title: '项目', markdown: '  ## 标记\r\n\r\n未删尾空格  \r\n', requestId: randomUUID(), baseVersion: 0 });
  return { dir, storage, auth, user, pages, page, login, token: result.token };
}

test('online backup restores an isolated, complete snapshot without earlier codes or sessions', async () => {
  const { dir, pages, page, user, auth, token, login } = await fixture();
  const code = auth.issueCode('recover');
  const child = pages.write(user, null, { title: 'Atlas', parentId: page.id, markdown: '中文', baseVersion: 0, requestId: randomUUID() });
  const latest = pages.write(user, page.id, { title: '改名', baseVersion: 1, requestId: randomUUID() });
  const folder = backupStorage(dir);
  pages.write(user, page.id, { title: '备份后', baseVersion: 2, requestId: randomUUID() });
  const target = join(dir, 'restored');
  expect(() => restoreStorage(folder, dir)).toThrow();
  restoreStorage(folder, target);
  const restored = openStorage(target);
  try {
    const docs = new Documents(restored.documents);
    expect(docs.read(user, page.id)).toEqual(latest);
    expect(docs.read(user, child.id)).toEqual(child);
    expect(restored.documents.read(restored.documents.library(user)!, page.id, 1)).toEqual(page);
    expect(pages.read(user, page.id).title).toBe('备份后');
    const otherAuth = new OwnerAuth(restored.auth);
    expect(auth.status(token).state).toBe('authenticated');
    expect(otherAuth.status(token).state).toBe('anonymous');
    expect(await otherAuth.authenticate('recover', { code, password: randomUUID() })).toBe('denied');
    expect(await otherAuth.authenticate('login', login)).toMatchObject({ session: { state: 'authenticated' } });
  } finally {
    restored.close();
  }
  appendFileSync(join(folder, 'snapshot.sqlite'), 'bad');
  const failed = join(dir, 'damaged');
  expect(() => restoreStorage(folder, failed)).toThrow(/checksum/);
  expect(existsSync(join(failed, 'prism.db'))).toBe(false);
});

test('interrupted SQLite writer leaves the previous revision readable after restart', async () => {
  const { dir, storage, user, page } = await fixture();
  storage.close();
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { Database } from './packages/database/dist/sqlite.js';
    const db = new Database(process.argv[1]);
    db.exec('BEGIN IMMEDIATE; UPDATE documents SET current_version = 2');
    process.kill(process.pid, 'SIGKILL');
  `, join(dir, 'prism.db')], { timeout: 5000 });
  expect(result.signal).toBe('SIGKILL');
  const reopened = openStorage(dir);
  try {
    expect(new Documents(reopened.documents).read(user, page.id)).toEqual(page);
  } finally {
    reopened.close();
  }
});

test('schema 2 owner survives explicit upgrade and a failed backup never starts migration', () => {
  const dir = temp();
  const file = join(dir, 'prism.db');
  const db = new Database(file);
  db.exec(`PRAGMA application_id = 0x5052534d;
    PRAGMA user_version = 2;
    CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
    INSERT INTO schema_migrations(version) VALUES(1),(2);`);
  createAuthTables(db);
  db.exec("INSERT INTO users VALUES ('owner-id', 'original', 'synthetic', 1)");
  db.close();
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  const blocked = join(dir, 'backups');
  writeFileSync(blocked, 'blocked');
  expect(() => upgradeStorage(dir)).toThrow();
  const original = new Database(file, { readOnly: true });
  expect(original.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
  expect(original.prepare("SELECT 1 FROM sqlite_schema WHERE name='documents'").get()).toBeUndefined();
  original.close();
  rmSync(blocked);
  const backup = upgradeStorage(dir)!;
  const copy = new Database(join(backup, 'snapshot.sqlite'), { readOnly: true });
  expect(copy.prepare('PRAGMA user_version').get()?.user_version).toBe(2);
  copy.close();
  const current = openStorage(dir);
  try {
    expect(current.auth.owner()).toMatchObject({ id: 'owner-id', username: 'original' });
    expect(current.documents.library('owner-id')).toBeTruthy();
  } finally {
    current.close();
  }
});
