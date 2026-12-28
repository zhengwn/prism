import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs, { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../../packages/database/src/sqlite.js';
import { expect, onTestFinished, test, vi } from 'vitest';
import { Agents, Documents, oauthDigest, OwnerAuth } from '../../packages/core/src/index.js';
import { backupStorage, openStorage, restoreStorage, upgradeStorage } from '../../packages/database/src/index.js';
import { createAuthTables } from '../../packages/database/src/auth.js';
import { createDocumentTables } from '../../packages/database/src/documents.js';
import { agentStore, createAgentTables } from '../../packages/database/src/agents.js';
import { createOAuthTables, oauthStore } from '../../packages/database/src/oauth.js';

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

test('a failed initial snapshot copy cannot leave a directory that opens as an empty library', async () => {
  const { dir, user, page } = await fixture();
  const backup = backupStorage(dir);
  const failed = join(dir, 'incomplete');
  const copy = vi.spyOn(fs, 'copyFileSync').mockImplementationOnce(() => { throw new Error('copy failed'); });
  try {
    expect(() => restoreStorage(backup, failed)).toThrow('copy failed');
  } finally {
    copy.mockRestore();
  }
  expect(() => openStorage(failed)).toThrow(/Incomplete restore/);
  expect(existsSync(join(failed, 'prism.db'))).toBe(false);
  const retry = join(dir, 'retry');
  restoreStorage(backup, retry);
  const restored = openStorage(retry);
  try {
    expect(new Documents(restored.documents).read(user, page.id)).toEqual(page);
    expect(fs.readdirSync(retry).some(name => name.endsWith('.sqlite'))).toBe(false);
  } finally {
    restored.close();
  }
});

test('restore excludes startup and a second restore even before its in-directory marker exists', async () => {
  const { dir } = await fixture();
  const backup = backupStorage(dir);
  const failed = join(dir, 'failed-marker');
  const marker = vi.spyOn(fs, 'writeFileSync').mockImplementationOnce(path => {
    expect(path).toBe(join(failed, 'restoring.sqlite'));
    expect(() => openStorage(failed)).toThrow(/Incomplete restore/);
    expect(() => openStorage(failed, { create: false })).toThrow(/Incomplete restore/);
    expect(() => restoreStorage(backup, failed)).toThrow();
    throw new Error('marker write failed');
  });
  try {
    expect(() => restoreStorage(backup, failed)).toThrow('marker write failed');
  } finally {
    marker.mockRestore();
  }
  expect(() => openStorage(failed)).toThrow(/Incomplete restore/);
  expect(fs.readdirSync(failed)).toEqual([]);
  const retry = join(dir, 'new-attempt');
  restoreStorage(backup, retry);
  openStorage(retry, { create: false }).close();
});

test('restore publication refuses to replace a file that appeared after the initial reservation', async () => {
  const { dir } = await fixture();
  const backup = backupStorage(dir);
  const target = join(dir, 'raced');
  const file = join(target, 'prism.db');
  const link = fs.linkSync;
  const race = vi.spyOn(fs, 'linkSync').mockImplementationOnce((source, destination) => {
    expect(destination).toBe(file);
    writeFileSync(file, 'independent content', { flag: 'wx' });
    link(source, destination);
  });
  try {
    expect(() => restoreStorage(backup, target)).toThrow(/EEXIST/);
  } finally {
    race.mockRestore();
  }
  expect(fs.readFileSync(file, 'utf8')).toBe('independent content');
  expect(() => openStorage(target)).toThrow(/Incomplete restore/);
  expect(() => upgradeStorage(target)).toThrow(/Incomplete restore/);
});

test('maintenance commands never initialize a missing instance or an empty database', () => {
  const dir = temp();
  const missing = join(dir, 'missing');
  const run = (data: string, command: string, ...args: string[]) =>
    spawnSync(process.execPath, ['apps/server/dist/' + command + '.js', ...args], {
      env: { PRISM_SERVER_DATA_DIR: data, PRISM_EXPORT_DIR: join(dir, 'export') }, timeout: 10000, encoding: 'utf8',
    });
  for (const [command, ...args] of [
    ['maintenance', 'attachments', 'verify'], ['maintenance', 'attachments', 'local'],
    ['maintenance', 'attachments', 's3'], ['maintenance', 'export'], ['owner', 'recover'],
  ]) {
    const result = run(missing, command!, ...args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Service database does not exist');
    expect(existsSync(missing)).toBe(false);
  }
  const file = join(dir, 'prism.db');
  writeFileSync(file, '');
  expect(run(dir, 'maintenance', 'attachments', 'verify').status).toBe(1);
  expect(fs.statSync(file).size).toBe(0);
  const prepared = join(dir, 'prepared');
  openStorage(prepared).close();
  const verified = run(prepared, 'maintenance', 'attachments', 'verify');
  expect(verified.status).toBe(0);
  expect(verified.stdout).toContain('verified files 0');
});

test('a recovered library keeps restore sources, reasons and author history but not the original grant', async () => {
  const { dir, storage, user, page, pages } = await fixture();
  const manager = new Agents(storage.agents);
  const { connection, apiKey } = manager.create(user, { name: 'Editor', rootId: page.id, access: 'write' });
  const second = pages.write(manager.authenticate(apiKey), page.id, {
    requestId: 'edit', baseVersion: 1, title: '修订', append: '额外内容',
  });
  const restore = { requestId: 'restore', baseVersion: 2, sourceVersion: 1, reason: '纠正验证范围' };
  const third = pages.restore(user, page.id, restore);
  const fourth = pages.restore(user, page.id, { requestId: 'undo', baseVersion: 3, sourceVersion: 2 });
  const latest = pages.write(user, page.id, { requestId: 'rename', baseVersion: 4, title: '后续改名' });
  const target = join(dir, 'recovered-history');
  restoreStorage(backupStorage(dir), target);
  const restored = openStorage(target);
  try {
    expect(() => new Agents(restored.agents).authenticate(apiKey)).toThrow('unauthorized');
    const docs = new Documents(restored.documents);
    expect(docs.read(user, page.id)).toEqual(latest);
    expect(docs.revision(user, page.id, '2')).toEqual({ ...second, currentVersion: 5 });
    expect(docs.revision(user, page.id, '3')).toEqual({
      ...third, title: page.title, markdown: page.markdown, currentVersion: 5, restoredFrom: 1, restoreReason: restore.reason,
    });
    expect(docs.revision(user, page.id, '4')).toEqual({
      ...fourth, title: second.title, markdown: second.markdown, currentVersion: 5, restoredFrom: 2,
    });
    expect(docs.restore(user, page.id, restore)).toEqual(third);
    const history = restored.documents.history(restored.documents.library(user)!, page.id, 5, 3);
    expect(history).toEqual([
      { version: 4, title: second.title, authorId: user, updatedAt: fourth.updatedAt, restoredFrom: 2 },
      { version: 3, title: page.title, authorId: user, updatedAt: third.updatedAt, restoredFrom: 1, restoreReason: restore.reason },
      { version: 2, title: second.title, authorId: connection.id, updatedAt: second.updatedAt, agentName: connection.name },
    ]);
    expect(docs.read(user, page.id)).toEqual(latest);
  } finally {
    restored.close();
  }
});

test('restore provenance requires two ordered snapshots of the same document with identical content', async () => {
  const { dir, storage, user, page, pages } = await fixture();
  const store = storage.documents;
  const library = store.library(user)!;
  const second = pages.write(user, page.id, { requestId: 'title', baseVersion: 1, title: '改标题' });
  const third = pages.write(user, page.id, {
    requestId: 'text', baseVersion: 2, title: page.title, markdown: '不同正文',
  });
  expect(() => store.recordRestore(library, page.id, second.version, 1, '')).toThrow(/match/);
  expect(() => store.recordRestore(library, page.id, third.version, 1, '')).toThrow(/match/);
  expect(() => store.recordRestore(library, page.id, 3, 3, '')).toThrow(/CHECK/);
  const fourth = pages.restore(user, page.id, { requestId: 'restore', baseVersion: 3, sourceVersion: 1 });
  expect(() => store.recordRestore(library, page.id, 1, fourth.version, '')).toThrow(/CHECK/);
  expect(() => store.recordRestore(library, page.id, fourth.version, 1, '')).toThrow(/UNIQUE/);
  const other = pages.write(user, null, { requestId: 'other', baseVersion: 0, title: page.title });
  const db = new Database(join(dir, 'prism.db'));
  try {
    db.exec('PRAGMA foreign_keys=ON');
    // Both version numbers exist on the first page, but only version 1 exists on the other.
    const insert = db.prepare('INSERT INTO revision_restores VALUES (?, ?, 2, 1, ?)');
    expect(() => insert.run(library, other.id, '')).toThrow(/FOREIGN KEY/);
    expect(() => insert.run(library, page.id, null)).toThrow(/NOT NULL/);
    // A valid FK alone does not prove the restored text matches its stated source.
    db.exec('UPDATE revision_restores SET source_version=3 WHERE version=4');
    expect(() => backupStorage(dir)).toThrow(/match its source/);
  } finally {
    db.close();
  }
});

test('backups preserve agent attribution but restored instances cannot reuse any key', async () => {
  const { dir, storage, user, page, pages } = await fixture();
  const agents = new Agents(storage.agents);
  const { apiKey, connection } = agents.create(user, { name: '测试连接', access: 'create', rootId: page.id });
  const authored = pages.write(agents.authenticate(apiKey), null, {
    requestId: 'first', parentId: page.id, baseVersion: 0, title: 'Atlas',
  });
  const grantId = randomUUID();
  const grantDigest = oauthDigest('client', grantId);
  const tokenDigest = createHash('sha256').update(randomUUID()).digest('hex');
  const expiry = Math.floor(Date.now() / 1000) + 300;
  storage.oauth.put('first', 'Grant', grantDigest, '{}', grantDigest, expiry);
  storage.oauth.put('first', 'RefreshToken', tokenDigest, '{}', grantDigest, expiry);
  // Also clear grants that were captured between provider creation and owner approval.
  storage.oauth.put('pending', 'Grant', tokenDigest, '{}', tokenDigest, expiry);
  const oauth = agents.approveOAuth(user, { name: 'OAuth', rootId: page.id, access: 'create' }, 'client', grantId);
  const contribution = pages.write(agents.authenticateOAuth('client', grantId, user), null, {
    requestId: 'first', parentId: page.id, baseVersion: 0, title: '复盘',
  });
  expect(contribution.id).not.toBe(authored.id);
  const snapshot = backupStorage(dir);
  const target = join(dir, 'recovered');
  restoreStorage(snapshot, target);
  const restored = openStorage(target);
  try {
    const manager = new Agents(restored.agents);
    expect(() => manager.authenticate(apiKey)).toThrow('unauthorized');
    expect(() => manager.authenticateOAuth('client', grantId, user)).toThrow('unauthorized');
    expect(restored.oauth.find('first', 'Grant', grantDigest, 0)).toBeUndefined();
    expect(restored.oauth.find('first', 'RefreshToken', tokenDigest, 0)).toBeUndefined();
    expect(restored.oauth.find('pending', 'Grant', tokenDigest, 0)).toBeUndefined();
    expect(storage.oauth.find('first', 'RefreshToken', tokenDigest, 0)).toBeDefined();
    expect(storage.oauth.find('pending', 'Grant', tokenDigest, 0)).toBeDefined();
    expect(manager.list(user)).toHaveLength(2);
    for (const item of manager.list(user)) expect(item.revokedAt).toBeTypeOf('number');
    const docs = new Documents(restored.documents);
    expect(docs.read(user, authored.id)).toEqual(authored);
    expect(docs.read(user, contribution.id)).toEqual(contribution);
    expect(agents.authenticate(apiKey).authorize().id).toBe(connection.id);
    expect(agents.authenticateOAuth('client', grantId, user).authorize().id).toBe(oauth.id);
  } finally {
    restored.close();
  }
});

test('OAuth approvals share input and document checks without creating an API key', async () => {
  const { dir, storage, user, page, pages } = await fixture();
  const manager = new Agents(storage.agents);
  const input = { rootId: page.id, name: '  Editor  ' };
  const client = 'test-client';
  // A provider ID shaped like a Prism key must still be unusable as an API key.
  const grant = 'prism_' + randomBytes(32).toString('base64url');
  for (const bad of [{ ...input, oauthClientId: client }, { ...input, owner: user },
    { ...input, name: ' ' }, { ...input, access: 'admin' }]) {
    expect(() => manager.approveOAuth(user, bad, client, grant)).toThrow('invalid');
  }
  expect(() => manager.approveOAuth(user, input, '', grant)).toThrow('invalid');
  expect(() => manager.approveOAuth(user, input, client, '')).toThrow('invalid');
  expect(() => manager.approveOAuth('other', input, client, grant)).toThrow('missing');
  const connection = manager.approveOAuth(user, input, client, grant);
  expect(connection).toMatchObject({ oauthClientId: client, name: 'Editor', access: 'read' });
  expect(connection).not.toHaveProperty('apiKey');
  expect(() => manager.approveOAuth(user, { ...input, access: 'write' }, client, grant)).toThrow('invalid');
  expect(() => manager.rotate(user, connection.id)).toThrow('missing');
  expect(manager.list(user)).toEqual([connection]);
  expect(JSON.stringify(connection)).not.toContain(grant);
  const db = new Database(join(dir, 'prism.db'), { readOnly: true });
  try {
    const record = db.prepare('SELECT * FROM agent_connections').get();
    expect(JSON.stringify(record)).not.toContain(grant);
    expect(record?.key_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(record?.key_digest).not.toBe(createHash('sha256').update(grant).digest('hex'));
  } finally {
    db.close();
  }
  expect(() => manager.authenticate(grant)).toThrow('unauthorized');
  expect(() => manager.authenticateOAuth(client, grant, 'other')).toThrow('unauthorized');
  expect(() => manager.authenticateOAuth('other', grant, user)).toThrow('unauthorized');
  expect(() => manager.authenticateOAuth(client, 'other', user)).toThrow('unauthorized');
  const session = manager.authenticateOAuth(client, grant, user);
  const hidden = pages.write(user, null, { requestId: 'private', title: 'Private', baseVersion: 0 });
  expect(pages.read(session, page.id)).toEqual(page);
  expect(() => pages.read(session, hidden.id)).toThrow('missing');
  expect(() => pages.write(session, page.id, { requestId: 'bad', title: 'Changed', baseVersion: 1 })).toThrow('forbidden');
});

test('OAuth revocation rejects previously authorized reads and retries without affecting another grant', async () => {
  const { storage, user, page, pages } = await fixture();
  const manager = new Agents(storage.agents);
  const input = { rootId: page.id, name: 'Writer', access: 'write' };
  const first = manager.approveOAuth(user, input, 'client', 'grant-a');
  const second = manager.approveOAuth(user, input, 'client', 'grant-b');
  const session = manager.authenticateOAuth('client', 'grant-a', user);
  const update = { requestId: 'change', baseVersion: 1, append: '追加' };
  const latest = pages.write(session, page.id, update);
  expect(latest.authorId).toBe(first.id);
  expect(pages.write(manager.authenticateOAuth('client', 'grant-a', user), page.id, update)).toEqual(latest);
  expect(() => manager.revoke('other', first.id)).toThrow('missing');
  expect(manager.revoke(user, first.id)).toMatchObject({ oauthClientId: 'client', revokedAt: expect.any(Number) });
  expect(() => manager.authenticateOAuth('client', 'grant-a', user)).toThrow('unauthorized');
  expect(() => pages.read(session, page.id)).toThrow('unauthorized');
  expect(() => pages.write(session, page.id, update)).toThrow('unauthorized');
  const other = manager.authenticateOAuth('client', 'grant-b', user);
  expect(other.authorize().id).toBe(second.id);
  expect(pages.read(other, page.id)).toEqual(latest);
});

test('key digests survive restart and agents cannot target a different library', async () => {
  const { dir, storage, user, page, pages } = await fixture();
  const db = new Database(join(dir, 'prism.db'));
  db.exec("INSERT INTO users(id,username,credential) VALUES('other','other','disabled')");
  const other = pages.write('other', null, { title: '隐藏', requestId: 'other', baseVersion: 0 });
  const agents = new Agents(storage.agents);
  const { apiKey, connection } = agents.create(user, { name: 'A', rootId: page.id, access: 'write' });
  try {
    const record = db.prepare('SELECT * FROM agent_connections').get();
    expect(JSON.stringify(record).includes(apiKey)).toBe(false);
    expect(record?.key_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(() => agents.create(user, { name: 'B', rootId: other.id })).toThrow('missing');
    expect(() => agents.rotate('other', connection.id)).toThrow('missing');
    expect(agents.list('other')).toEqual([]);
  } finally {
    db.close();
  }
  storage.close();
  const next = openStorage(dir);
  try {
    const session = new Agents(next.agents).authenticate(apiKey);
    const docs = new Documents(next.documents);
    expect(docs.read(session, page.id)).toEqual(page);
    expect(() => docs.read(session, other.id)).toThrow('missing');
    expect(() => docs.search(session, '隐藏', other.id)).toThrow('missing');
    expect(docs.search(session, '隐藏').items).toEqual([]);
    expect(() => docs.write(session, null, {
      requestId: 'bad', parentId: other.id, title: '越界', baseVersion: 0,
    })).toThrow('missing');
  } finally {
    next.close();
  }
});

test('schema 3 requires a backed-up upgrade and replays the original owner request after later edits', () => {
  const dir = temp();
  // Freeze schema 3's normalized field order and null root parent independently of the current writer.
  const input = { requestId: 'old-request', baseVersion: 0, title: '原文', markdown: '旧版内容' };
  const fingerprint = createHash('sha256').update(JSON.stringify([null, { ...input, parentId: null }])).digest('hex');
  const db = new Database(join(dir, 'prism.db'));
  db.exec(`PRAGMA application_id = 0x5052534d;
    PRAGMA user_version = 3;
    CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
    INSERT INTO schema_migrations(version) VALUES(1),(2),(3);`);
  createAuthTables(db);
  createDocumentTables(db);
  db.exec(`BEGIN;
    INSERT INTO users VALUES('owner','original','placeholder',1);
    INSERT INTO documents(library_id,id,access,created_at,current_version)
      SELECT id,'old','private',1,1 FROM libraries;`);
  db.prepare("INSERT INTO revisions SELECT id,'old',1,?,?,'owner',1,?,? FROM libraries")
    .run(input.title, input.markdown, input.requestId, fingerprint);
  db.exec('COMMIT');
  db.close();
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  const folder = upgradeStorage(dir)!;
  expect(fs.statSync(join(folder, 'snapshot.sqlite')).mode & 0o777).toBe(0o600);
  const backup = new Database(join(folder, 'snapshot.sqlite'), { readOnly: true });
  expect(backup.prepare('PRAGMA user_version').get()?.user_version).toBe(3);
  backup.close();
  const upgraded = openStorage(dir);
  try {
    expect(new Agents(upgraded.agents).list('owner')).toEqual([]);
    const docs = new Documents(upgraded.documents);
    const original = docs.read('owner', 'old');
    expect(original).toMatchObject({ id: 'old', version: 1, markdown: '旧版内容', authorId: 'owner' });
    const latest = docs.write('owner', 'old', { title: '新版', baseVersion: 1, requestId: 'next' });
    expect(latest.version).toBe(2);
    expect(docs.write('owner', null, input)).toEqual(original);
    expect(() => docs.write('owner', null, { ...input, markdown: '不同内容' })).toThrow('request_reused');
    expect(docs.list('owner', {}).items.map(item => item.id)).toEqual(['old']);
    expect(docs.read('owner', 'old')).toEqual(latest);
  } finally {
    upgraded.close();
  }
});

test('schema 4 upgrade preserves existing API keys, revocations, attribution and write replay', () => {
  const dir = temp();
  const apiKey = 'prism_' + randomBytes(32).toString('base64url');
  const keyHash = createHash('sha256').update(apiKey).digest('hex');
  const change = { requestId: 'edit', baseVersion: 1, title: '第二版' };
  const fingerprint = createHash('sha256').update(JSON.stringify(['root', { ...change, parentId: null }])).digest('hex');
  const db = new Database(join(dir, 'prism.db'));
  try {
    db.exec(`PRAGMA application_id = 0x5052534d;
      PRAGMA user_version = 4;
      CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
      INSERT INTO schema_migrations(version) VALUES(1),(2),(3),(4);`);
    createAuthTables(db);
    createDocumentTables(db);
    createAgentTables(db);
    db.exec(`BEGIN;
      INSERT INTO users VALUES('owner','original','placeholder',1);
      INSERT INTO documents(library_id,id,access,created_at,current_version)
        SELECT id,'root','private',1,2 FROM libraries;
      INSERT INTO revisions SELECT id,'root',1,'首版','正文','owner',1,'first','unused',NULL FROM libraries;
      INSERT INTO agent_connections SELECT 'revoked',id,'root','Reader','read',NULL,1,2 FROM libraries;`);
    db.prepare("INSERT INTO agent_connections SELECT 'active',id,'root','Writer','write',?,1,NULL FROM libraries")
      .run(keyHash);
    db.prepare("INSERT INTO revisions SELECT id,'root',2,?,'正文','owner',2,'agent:active:edit',?,'active' FROM libraries")
      .run(change.title, fingerprint);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  const folder = upgradeStorage(dir)!;
  const backup = new Database(join(folder, 'snapshot.sqlite'), { readOnly: true });
  try {
    expect(backup.prepare('PRAGMA user_version').get()?.user_version).toBe(4);
    expect(backup.prepare("SELECT key_digest FROM agent_connections WHERE id='active'").get()?.key_digest).toBe(keyHash);
  } finally {
    backup.close();
  }
  const storage = openStorage(dir);
  try {
    const manager = new Agents(storage.agents);
    const session = manager.authenticate(apiKey);
    expect(session.authorize()).toMatchObject({ id: 'active', access: 'write', owner: 'owner' });
    expect(session.authorize()).not.toHaveProperty('oauthClientId');
    expect(() => manager.authenticateOAuth('client', apiKey, 'owner')).toThrow('unauthorized');
    expect(() => manager.rotate('owner', 'revoked')).toThrow('missing');
    const docs = new Documents(storage.documents);
    const page = docs.read(session, 'root');
    expect(page).toMatchObject({ version: 2, title: change.title, markdown: '正文', authorId: 'active', agentName: 'Writer' });
    expect(docs.write(session, 'root', change)).toEqual(page);
    expect(docs.read('owner', 'root')).toEqual(page);
  } finally {
    storage.close();
  }
});

test.each([5, 6])('schema %i upgrade preserves author history, retries and existing credentials only', version => {
  const dir = temp();
  const db = new Database(join(dir, 'prism.db'));
  const grantId = randomUUID();
  const grantDigest = oauthDigest('client', grantId);
  const change = { requestId: 'change', baseVersion: 1, append: '旧版记录' };
  const fingerprint = createHash('sha256').update(JSON.stringify(['root', { ...change, parentId: null }])).digest('hex');
  let apiKey: string;
  let authorId: string;
  try {
    db.exec(`PRAGMA application_id = 0x5052534d;
      PRAGMA user_version = ${version};
      CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
      INSERT INTO schema_migrations(version) VALUES(1),(2),(3),(4),(5);`);
    createAuthTables(db);
    createDocumentTables(db);
    createAgentTables(db);
    db.exec(`ALTER TABLE agent_connections ADD COLUMN oauth_client_id TEXT
      CHECK (oauth_client_id IS NULL OR length(oauth_client_id) > 0);
      BEGIN;
      INSERT INTO users VALUES('owner','original','placeholder',1);
      INSERT INTO documents(library_id,id,access,created_at,current_version)
        SELECT id,'root','private',1,1 FROM libraries;
      INSERT INTO revisions SELECT id,'root',1,'Atlas','','owner',1,'first','unused',NULL FROM libraries;
      COMMIT;`);
    if (version === 6) {
      createOAuthTables(db);
      db.exec('INSERT INTO schema_migrations(version) VALUES(6)');
      oauthStore(db).put('legacy', 'Grant', grantDigest, '{}', grantDigest, Math.floor(Date.now() / 1000) + 600);
    }
    const manager = new Agents(agentStore(db));
    apiKey = manager.create('owner', { rootId: 'root', name: 'Reader' }).apiKey;
    authorId = manager.approveOAuth('owner', { rootId: 'root', name: 'Writer', access: 'write' }, 'client', grantId).id;
    db.exec('BEGIN; UPDATE documents SET current_version=2');
    db.prepare("INSERT INTO revisions SELECT id,'root',2,'Atlas',?,'owner',2,?,?,? FROM libraries")
      .run(change.append, 'agent:' + authorId + ':change', fingerprint, authorId);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  const folder = upgradeStorage(dir)!;
  const backup = new Database(join(folder, 'snapshot.sqlite'), { readOnly: true });
  try {
    expect(backup.prepare('PRAGMA user_version').get()?.user_version).toBe(version);
    expect(backup.prepare("SELECT 1 FROM sqlite_schema WHERE name='revision_restores'").get()).toBeUndefined();
    expect(Boolean(backup.prepare("SELECT 1 FROM sqlite_schema WHERE name='oauth_records'").get())).toBe(version === 6);
  } finally {
    backup.close();
  }
  const storage = openStorage(dir);
  try {
    const manager = new Agents(storage.agents);
    const docs = new Documents(storage.documents);
    const page = docs.read(manager.authenticate(apiKey), 'root');
    expect(page).toMatchObject({ authorId, version: 2, markdown: change.append });
    const writer = manager.authenticateOAuth('client', grantId, 'owner');
    expect(writer.authorize().id).toBe(authorId);
    expect(docs.write(writer, 'root', change)).toEqual(page);
    expect(manager.list('owner')).toHaveLength(2);
    expect(storage.documents.history(storage.documents.library('owner')!, 'root', null, 10)).toEqual([
      { version: 2, title: 'Atlas', authorId, agentName: 'Writer', updatedAt: 2 },
      { version: 1, title: 'Atlas', authorId: 'owner', updatedAt: 1 },
    ]);
    expect(Boolean(storage.oauth.find('legacy', 'Grant', grantDigest, 0))).toBe(version === 6);
  } finally {
    storage.close();
  }
  const current = new Database(join(dir, 'prism.db'), { readOnly: true });
  try {
    expect(current.prepare('SELECT count(*) AS n FROM oauth_records').get()?.n).toBe(version === 6 ? 1 : 0);
    expect(current.prepare('SELECT 1 FROM revision_restores').get()).toBeUndefined();
  } finally {
    current.close();
  }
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
