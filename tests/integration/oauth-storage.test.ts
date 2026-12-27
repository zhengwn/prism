import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, onTestFinished, test } from 'vitest';
import { Agents, Documents, oauthDigest } from '../../packages/core/src/index.js';
import { openMemoryStorage, openStorage, type OAuthStore } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';

const digest = () => createHash('sha256').update(randomUUID()).digest('hex');
const grant = digest();
const token = digest();
const data = { payload: '{"scope":"prism:read"}', consumedAt: null };

function directory() {
  const path = mkdtempSync(join(tmpdir(), 'prism-oauth-'));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function seed(store: OAuthStore, namespace: string, grantDigest = grant, start = 0) {
  store.put(namespace, 'Grant', grantDigest, '{}', grantDigest, start + 200);
  store.put(namespace, 'AccessToken', token, data.payload, grantDigest, start + 110);
  store.put(namespace, 'RefreshToken', token, data.payload, grantDigest, start + 250);
}

test('only supported models and token rows bound to an existing grant can be persisted', () => {
  const storage = openMemoryStorage();
  onTestFinished(() => storage.close());
  const store = storage.oauth;
  expect(() => store.put('a', 'Grant', grant, '{}', token, 200)).toThrow();
  expect(() => store.put('a', 'Grant', 'invalid', '{}', 'invalid', 200)).toThrow();
  for (const payload of ['invalid', 'null', '[]']) {
    expect(() => store.put('a', 'Grant', grant, payload, grant, 200)).toThrow();
  }
  seed(store, 'a');
  for (const model of ['Session', 'Interaction', 'AuthorizationCode', 'Other']) {
    expect(() => store.put('a', model, token, '{}', grant, 200)).toThrow();
  }
  expect(() => store.put('a', 'AccessToken', digest(), '{}', token, 200)).toThrow();
  expect(() => store.put('b', 'RefreshToken', token, '{}', grant, 200)).toThrow();
  expect(store.find('a', 'RefreshToken', token, 100)).toEqual(data);
});

test('expiry and consumption check both the record and grant before any prune', () => {
  const storage = openMemoryStorage();
  onTestFinished(() => storage.close());
  const store = storage.oauth;
  seed(store, 'a');
  expect(store.find('a', 'AccessToken', token, 109)).toEqual(data);
  expect(store.find('a', 'AccessToken', token, 110)).toBeUndefined();
  expect(store.consume('a', 'AccessToken', token, 110)).toBe(false);
  expect(store.find('a', 'RefreshToken', token, 199)).toEqual(data);
  expect(store.find('a', 'RefreshToken', token, 200)).toBeUndefined();
  expect(store.consume('a', 'RefreshToken', token, 200)).toBe(false);
  store.prune(110);
  expect(store.find('a', 'AccessToken', token, 0)).toBeUndefined();
  expect(store.find('a', 'RefreshToken', token, 110)).toEqual(data);
  store.prune(200);
  expect(store.find('a', 'Grant', grant, 0)).toBeUndefined();
  expect(() => store.put('a', 'AccessToken', digest(), '{}', grant, 201)).toThrow();
});

test('an expired Grant stops management, inherited access and new source grants without waiting for pruning', () => {
  const storage = openMemoryStorage();
  onTestFinished(() => storage.close());
  const owner = 'owner';
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const docs = new Documents(storage.documents);
  const agents = new Agents(storage.agents);
  const library = storage.documents.library(owner)!;
  const stamp = () => ({ requestId: randomUUID(), baseVersion: 0 });
  const root = docs.write(owner, null, { ...stamp(), title: 'Atlas' });
  const now = Math.floor(Date.now() / 1000);
  const hash = oauthDigest('client', 'synthetic');
  const grantAt = (ns: string, expires: number) => storage.oauth.put(ns, 'Grant', hash, '{}', hash, expires);
  grantAt('primary', now + 300);
  const input = { name: 'Reader', rootId: root.id };
  const { id } = agents.approveOAuth(owner, input, 'client', 'synthetic');
  const session = agents.authenticateOAuth('client', 'synthetic', owner);
  const other = agents.create(owner, input);
  const rule = { name: 'Steps', description: 'Verify', body: 'Check evidence', action: 'publish', agentIds: [id] };
  const skill = docs.skills.write(owner, null, { ...stamp(), ...rule });
  const template = docs.templates.write(owner, null, { ...stamp(), name: 'Report', markdown: '', agentIds: [id] });
  const collect = (text: string) => docs.sources.write(owner, null, {
    ...stamp(), title: text, text, documentId: root.id, documentVersion: 1,
  });
  const before = collect('Before');
  expect(docs.tree.agentScope(owner, id).sources).toHaveLength(1);
  // An expired access token alone does not end its parent Grant.
  storage.oauth.put('primary', 'AccessToken', token, data.payload, hash, now - 1);
  expect(session.authorize().id).toBe(id);
  grantAt('primary', now - 1);
  expect(() => session.authorize()).toThrow('unauthorized');
  expect(() => agents.authenticateOAuth('client', 'synthetic', owner)).toThrow('unauthorized');
  expect(agents.list(owner).find(item => item.id === id)?.revokedAt).toBe((now - 1) * 1000);
  expect(() => docs.tree.agentScope(owner, id)).toThrow('missing');
  expect(docs.tree.permissions(owner, root.id).items.map(item => item.agentId)).toEqual([other.connection.id]);
  expect(storage.documents.tree.topology(library, id).every(item => !item.setting)).toBe(true);
  expect(docs.sources.permissions(owner, before.id).items.map(item => item.agentId)).toEqual([other.connection.id]);
  expect(storage.documents.searchIndex.sourceIds(library, id)).toEqual([]);
  expect(docs.skills.connections(owner).items.map(item => item.id)).toEqual([other.connection.id]);
  expect(docs.templates.connections(owner).items.map(item => item.id)).toEqual([other.connection.id]);
  expect(docs.skills.detail(owner, skill.id).entry.agentIds).toEqual([]);
  expect(docs.templates.get(owner, template.id).agentIds).toEqual([]);
  expect(() => docs.skills.write(owner, null, { ...stamp(), ...rule })).toThrow('missing');
  expect(() => docs.templates.write(owner, null, { ...stamp(), name: 'New', markdown: '', agentIds: [id] })).toThrow('missing');
  const after = collect('After');
  // Another live namespace for the same binding retains earlier grants only.
  grantAt('secondary', now + 300);
  expect(session.authorize().id).toBe(id);
  expect(storage.documents.sources.access(library, before.id, id)).toBe('read');
  expect(storage.documents.sources.access(library, after.id, id)).toBe('none');
  expect(docs.sources.read(agents.authenticate(other.apiKey), after.id).title).toBe('After');
});

test('destroy and revoke isolate namespaces, cascade grant deletion and reject late token writes', () => {
  const storage = openMemoryStorage();
  onTestFinished(() => storage.close());
  const store = storage.oauth;
  seed(store, 'a');
  seed(store, 'b');
  store.destroy('a', 'AccessToken', token);
  expect(store.find('a', 'AccessToken', token, 100)).toBeUndefined();
  expect(store.find('a', 'RefreshToken', token, 100)).toEqual(data);
  store.revoke('a', grant);
  expect(store.find('a', 'Grant', grant, 100)).toBeUndefined();
  expect(() => store.put('a', 'RefreshToken', digest(), '{}', grant, 200)).toThrow();
  expect(store.find('b', 'RefreshToken', token, 100)).toEqual(data);
  expect(store.find('b', 'AccessToken', token, 100)).toEqual(data);
  store.destroy('b', 'Grant', grant);
  // Recreate only the grant to prove the children were deleted, not just hidden.
  for (const ns of ['a', 'b']) {
    store.put(ns, 'Grant', grant, '{}', grant, 200);
    expect(store.find(ns, 'RefreshToken', token, 100)).toBeUndefined();
    expect(store.find(ns, 'AccessToken', token, 100)).toBeUndefined();
  }
});

test('two SQLite writers consume a refresh token once and later upsert cannot reset it', async () => {
  const dir = directory();
  const storage = openStorage(dir);
  seed(storage.oauth, 'a');
  seed(storage.oauth, 'b');
  storage.close();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const workers = [0, 1].map(() => new Worker(`
    const { parentPort, workerData: { dir, token, gate } } = require('node:worker_threads');
    const { openStorage } = require('./packages/database/dist/index.js');
    const storage = openStorage(dir);
    parentPort.postMessage('ready');
    Atomics.wait(gate, 0, 0, 5000);
    const consumed = storage.oauth.consume('a', 'RefreshToken', token, 100);
    storage.close();
    parentPort.postMessage(consumed);
  `, { eval: true, workerData: { dir, token, gate } }));
  try {
    await Promise.all(workers.map(worker => once(worker, 'message')));
    const results = workers.map(worker => once(worker, 'message').then(([value]) => value));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    expect((await Promise.all(results)).sort()).toEqual([false, true]);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
  const reopened = openStorage(dir);
  try {
    const store = reopened.oauth;
    store.put('a', 'RefreshToken', token, '{"scope":"changed"}', grant, 101);
    expect(store.find('a', 'RefreshToken', token, 102)).toEqual({ ...data, consumedAt: 100 });
    expect(store.consume('a', 'RefreshToken', token, 102)).toBe(false);
    expect(store.find('b', 'RefreshToken', token, 102)).toEqual(data);
    expect(store.consume('b', 'RefreshToken', token, 102)).toBe(true);
  } finally {
    reopened.close();
  }
});

test('owner revocation and expiry retire the bound connection and credentials in one transaction', () => {
  const dir = directory();
  const storage = openStorage(dir);
  const db = new Database(join(dir, 'prism.db'));
  try {
    storage.auth.createOwner('owner', 'test', 'disabled');
    const root = new Documents(storage.documents).write('owner', null, {
      requestId: 'first', title: 'Atlas', baseVersion: 0,
    });
    const agents = new Agents(storage.agents);
    const store = storage.oauth;
    const input = { name: 'Reader', rootId: root.id };
    const key = agents.create('owner', input);
    const first = oauthDigest('client', 'first');
    const second = oauthDigest('client', 'second');
    const start = Math.floor(Date.now() / 1000);
    seed(store, 'first', first, start);
    seed(store, 'second', second, start);
    seed(store, 'unbound', grant, start);
    const a = agents.approveOAuth('owner', input, 'client', 'first');
    const b = agents.approveOAuth('owner', input, 'client', 'second');
    const live = agents.authenticateOAuth('client', 'second', 'owner');
    db.exec("CREATE TRIGGER interrupt BEFORE DELETE ON oauth_records BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    expect(() => agents.revoke('owner', a.id)).toThrow('interrupted');
    expect(() => store.prune(start + 200)).toThrow('interrupted');
    expect(agents.list('owner').every(item => item.revokedAt === null)).toBe(true);
    expect(store.find('first', 'AccessToken', token, start + 100)).toEqual(data);
    db.exec('DROP TRIGGER interrupt');
    agents.revoke('owner', a.id);
    expect(store.find('first', 'Grant', first, start + 100)).toBeUndefined();
    expect(store.find('first', 'RefreshToken', token, start + 100)).toBeUndefined();
    expect(store.find('second', 'RefreshToken', token, start + 100)).toEqual(data);
    store.put('later', 'Grant', second, '{}', second, start + 201);
    store.prune(start + 200);
    expect(live.authorize().id).toBe(b.id);
    store.prune(start + 201);
    expect(() => live.authorize()).toThrow('unauthorized');
    expect(agents.list('owner').find(item => item.id === b.id)?.revokedAt).toBe((start + 201) * 1000);
    expect(agents.authenticate(key.apiKey).authorize().id).toBe(key.connection.id);
    expect(db.prepare('SELECT 1 FROM oauth_records').get()).toBeUndefined();
  } finally {
    db.close();
    storage.close();
  }
});
