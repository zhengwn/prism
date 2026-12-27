import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import type { LibraryPage } from '../../packages/contracts/src/index.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { openStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';

function summary({ version, title, authorId, agentName, updatedAt }: LibraryPage) {
  return { version, title, authorId, updatedAt, ...(agentName && { agentName }) };
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'prism-history-'));
  const storage = openStorage(dir);
  const db = new Database(join(dir, 'prism.db'));
  const app = buildApp({ storage, localMcp: true });
  onTestFinished(async () => {
    db.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const auth = new OwnerAuth(storage.auth);
  const login = await auth.authenticate('setup', {
    code: auth.issueCode('setup'), username: 'owner', password: randomUUID(),
  });
  if (typeof login === 'string') throw new Error('Fixture setup failed');
  const owner = storage.auth.owner()!.id;
  const docs = new Documents(storage.documents);
  const agents = new Agents(storage.agents);
  const add = (title: string, parentId?: string) =>
    docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title, parentId, markdown: title + ' 原文' });
  const parent = add('私人项目');
  const root = add('Atlas', parent.id);
  const issue = (name: string, access: string) => agents.create(owner, { name, access, rootId: root.id });
  const headers = {
    host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787', 'x-prism-request': 'web',
    cookie: 'prism_session=' + login.token,
  };
  const endpoint = '/api/v1/documents/';
  const get = (id: string, suffix = '', extra = {}) => app.inject({
    url: endpoint + id + '/revisions' + suffix, headers: { ...headers, ...extra },
  });
  const restore = (id: string, payload: object, extra = {}) => app.inject({
    method: 'POST', url: endpoint + id + '/restore', payload, headers: { ...headers, ...extra },
  });
  const edit = (id: string, payload: object) => app.inject({ method: 'PATCH', url: endpoint + id, payload, headers });
  return { dir, db, storage, docs, agents, owner, parent, root, issue, get, edit, restore };
}

test('restoring the owner correction adds a fourth revision without changing grants, authors or earlier retries', async () => {
  const { docs, agents, owner, parent, root, issue, get, edit, restore } = await fixture();
  const a = issue('A', 'create');
  const author = agents.authenticate(a.apiKey);
  const first = docs.write(author, null, {
    requestId: 'create', parentId: root.id, baseVersion: 0, title: '发布复盘', markdown: '离线首次启动成功。',
  });
  const { id } = first;
  const correction = await edit(id, {
    requestId: 'correct', baseVersion: 1, title: '验证范围', markdown: '仅测试机 A 首次离线启动成功。\r\n\r\n升级安装未验证。\r\n',
  });
  expect(correction.statusCode).toBe(200);
  const second = correction.json<LibraryPage>();
  const c = issue('C', 'write');
  const writer = agents.authenticate(c.apiKey);
  const change = { requestId: 'append', baseVersion: 2, title: '新增验证', append: '错误记录显示升级安装成功。' };
  const third = docs.write(writer, id, change);
  expect(third).toMatchObject({ version: 3, authorId: c.connection.id, agentName: 'C' });
  agents.revoke(owner, a.connection.id);
  const reader = agents.authenticate(issue('B', 'read').apiKey);
  const access = agents.list(owner);
  const reason = '测试记录属于另一款应用';
  const saved = await restore(id, { requestId: 'restore', baseVersion: 3, sourceVersion: 2, reason });
  expect(saved.statusCode).toBe(200);
  const fourth = saved.json<LibraryPage>();
  expect(fourth).toMatchObject({ ...second, version: 4, updatedAt: expect.any(Number), authorId: owner });
  expect(fourth.agentName).toBeUndefined();
  expect(agents.list(owner)).toEqual(access);
  expect(() => docs.read(author, id)).toThrow('unauthorized');
  expect(() => docs.read(reader, parent.id)).toThrow('missing');
  expect(docs.search(reader, '升级安装未验证')).toEqual({
    items: [{ documentId: id, revision: 4, title: second.title, snippet: second.markdown }], nextCursor: null,
  });
  expect(docs.search(reader, '错误记录').items).toEqual([]);
  expect(docs.read(reader, id)).not.toHaveProperty('restoreReason');
  expect(docs.write(writer, id, change)).toEqual(third);
  expect(docs.read(owner, id).version).toBe(4);
  agents.revoke(owner, c.connection.id);
  expect(() => docs.write(writer, id, change)).toThrow('unauthorized');

  const history = await get(id);
  expect(history.statusCode).toBe(200);
  expect(history.headers['cache-control']).toBe('no-store');
  expect(history.json()).toEqual({
    items: [
      { ...summary(fourth), restoredFrom: 2, restoreReason: reason },
      summary(third), summary(second), summary(first),
    ],
    currentVersion: 4, next: null,
  });
  for (const page of [first, second, third]) {
    const detail = await get(id, '/' + page.version);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toEqual({ ...page, currentVersion: 4, readingOrigin: 'http://127.0.0.1:8787' });
  }
  // Restoring A's original text neither reopens its revoked connection nor credits A with the new edit.
  const fifth = await restore(id, { requestId: 'original', baseVersion: 4, sourceVersion: 1 });
  expect(fifth.statusCode).toBe(200);
  expect(fifth.json()).toMatchObject({ version: 5, authorId: owner, title: first.title, markdown: first.markdown });
  expect(fifth.json()).not.toHaveProperty('agentName');
  expect(() => docs.read(author, id)).toThrow('unauthorized');
  expect(docs.read(reader, id).version).toBe(5);
  expect((await get(id, '/4')).json()).toEqual({
    ...fourth, currentVersion: 5, restoredFrom: 2, restoreReason: reason, readingOrigin: 'http://127.0.0.1:8787',
  });
});

test('history pages are compact, newest first and stable across a concurrent update', async () => {
  const { docs, owner, root, get } = await fixture();
  const versions = [summary(root)];
  for (let baseVersion = 1; baseVersion < 33; baseVersion++) {
    versions.unshift(summary(docs.write(owner, root.id, {
      baseVersion, title: '更新 ' + baseVersion, requestId: randomUUID(),
    })));
  }
  const page = (await get(root.id)).json();
  expect(page).toEqual({ items: versions.slice(0, 30), currentVersion: 33, next: 4 });
  docs.write(owner, root.id, { requestId: randomUUID(), baseVersion: 33, markdown: '并发更新' });
  expect((await get(root.id, '?before=' + page.next + '&limit=2')).json()).toEqual({
    items: versions.slice(30, 32), currentVersion: 34, next: 2,
  });
  expect((await get(root.id, '?before=2&limit=1')).json()).toEqual({
    items: [summary(root)], currentVersion: 34, next: null,
  });
  expect((await get(root.id, '?before=1')).json()).toEqual({ items: [], currentVersion: 34, next: null });
  expect((await get(root.id, '?limit=100')).json().items).toHaveLength(34);
});

test('history and restore are owner-only and hide foreign documents even on a stale request', async () => {
  const { docs, agents, db, owner, root, issue, get, restore } = await fixture();
  const { id } = root;
  docs.write(owner, id, { requestId: 'second', baseVersion: 1, title: '更新' });
  const input = { requestId: 'restore', baseVersion: 2, sourceVersion: 1 };
  for (const access of ['read', 'create', 'write']) {
    const { apiKey } = issue(access, access);
    const agent = agents.authenticate(apiKey);
    expect(() => docs.history(agent, id, {})).toThrow('forbidden');
    expect(() => docs.revision(agent, id, '1')).toThrow('forbidden');
    expect(() => docs.restore(agent, id, input)).toThrow('forbidden');
    const headers = { cookie: '', authorization: 'Bearer ' + apiKey };
    for (const response of [await get(id, '', headers), await get(id, '/1', headers), await restore(id, input, headers)]) {
      expect(response.statusCode).toBe(401);
    }
  }
  expect((await restore(id, input, { origin: 'https://other.example.invalid' })).statusCode).toBe(403);
  expect((await restore(id, input, { 'x-prism-request': '' })).statusCode).toBe(403);
  expect(docs.read(owner, id).version).toBe(2);

  db.exec("INSERT INTO users(id,username,credential) VALUES('other','other','disabled')");
  const other = docs.write('other', null, { requestId: 'foreign', baseVersion: 0, title: '保密内容' });
  const missing = await get(randomUUID());
  expect(missing.statusCode).toBe(404);
  for (const response of [await get(other.id), await get(other.id, '/1'), await restore(other.id, input),
    await get(id, '/3'), await restore(randomUUID(), input)]) {
    expect([response.statusCode, response.body]).toEqual([404, missing.body]);
  }
  expect(docs.read('other', other.id)).toEqual(other);
});

test('invalid history filters, versions and forged restore fields leave no new revision', async () => {
  const { docs, owner, root, get, restore } = await fixture();
  const { id } = root;
  docs.write(owner, id, { requestId: 'second', baseVersion: 1, title: '更新' });
  for (const suffix of ['?limit=0', '?limit=101', '?limit=1.5', '?limit=1&limit=2', '?before=0',
    '?before=-1', '?before=1.5', '?before=9007199254740992', '?owner=other', '/0', '/-1', '/1e1', '/9007199254740992']) {
    expect((await get(id, suffix)).statusCode, suffix).toBe(400);
  }
  const input = { requestId: 'restore', baseVersion: 2, sourceVersion: 1 };
  for (const fields of [{ requestId: '' }, { baseVersion: '2' }, { baseVersion: 1.1 }, { sourceVersion: '1' },
    { sourceVersion: 0 }, { sourceVersion: 2 }, { sourceVersion: 3 }, { sourceVersion: 1.5 }, { authorId: owner },
    { parentId: root.id }, { title: '伪造' }, { markdown: '伪造' }, { reason: 1 }, { reason: '一\n二' },
    { reason: '一\r二' }, { reason: '一\0二' }, { reason: '一\u2028二' }, { reason: '一\u2029二' },
    { reason: '📄'.repeat(250) + '字' }]) {
    expect((await restore(id, { ...input, ...fields })).statusCode).toBe(400);
  }
  expect(docs.read(owner, id).version).toBe(2);
  const reason = '📄'.repeat(250);
  expect((await restore(id, { ...input, reason })).statusCode).toBe(200);
  expect((await get(id)).json().items[0]).toMatchObject({ restoredFrom: 1, restoreReason: reason });
});

test('only one restore wins and the request ID stays bound to its operation after later changes', async () => {
  const { docs, owner, root, get, edit, restore } = await fixture();
  const { id } = root;
  docs.write(owner, id, { requestId: 'second', baseVersion: 1, markdown: '第二版' });
  docs.write(owner, id, { requestId: 'third', baseVersion: 2, markdown: '第三版' });
  const a = { requestId: 'a', baseVersion: 3, sourceVersion: 1 };
  const b = { requestId: 'b', baseVersion: 3, sourceVersion: 2 };
  const responses = await Promise.all([restore(id, a), restore(id, b)]);
  expect(responses.map(r => r.statusCode).sort()).toEqual([200, 409]);
  const winner = responses.find(r => r.statusCode === 200)!.json<LibraryPage>();
  const request = responses[0].statusCode === 200 ? a : b;
  expect(winner.version).toBe(4);
  expect(responses.find(r => r.statusCode === 409)!.json()).toEqual({ error: 'conflict', latest: winner });
  const latest = docs.write(owner, id, { requestId: 'fifth', baseVersion: 4, markdown: '第五版' });
  expect((await restore(id, request)).json()).toEqual(winner);
  for (const response of [
    await restore(id, { ...request, sourceVersion: request === a ? 2 : 1 }),
    await restore(id, { ...request, reason: '不同理由' }),
    await restore(id, { ...request, requestId: 'second' }),
    await edit(id, { requestId: request.requestId, baseVersion: 5, title: '更名' }),
  ]) {
    expect(response.statusCode).toBe(409);
    expect(response.json()).toEqual({ error: 'request_reused' });
  }
  expect(docs.read(owner, id)).toEqual(latest);
  expect((await get(id)).json().items).toHaveLength(5);
});

test('restoration metadata failure rolls back the current revision, history and request ID together', async () => {
  const { db, dir, storage, docs, owner, root, get, restore } = await fixture();
  const second = docs.write(owner, root.id, { requestId: 'second', baseVersion: 1, title: '保留新版' });
  db.exec("CREATE TRIGGER fail_restore BEFORE INSERT ON revision_restores BEGIN SELECT RAISE(ABORT, 'private failure'); END");
  const input = { requestId: 'retry', baseVersion: 2, sourceVersion: 1, reason: '误改' };
  const failed = await restore(root.id, input);
  expect(failed.statusCode).toBe(503);
  expect(failed.body).not.toContain('private failure');
  expect(docs.read(owner, root.id)).toEqual(second);
  expect((await get(root.id)).json().items).toEqual([summary(second), summary(root)]);
  expect(db.prepare("SELECT 1 FROM revisions WHERE request_id='retry'").get()).toBeUndefined();
  expect(db.prepare('SELECT 1 FROM revision_restores').get()).toBeUndefined();
  db.exec('DROP TRIGGER fail_restore');
  const retried = await restore(root.id, input);
  expect(retried.statusCode).toBe(200);
  const third = retried.json<LibraryPage>();
  expect(third).toMatchObject({ version: 3, title: root.title, markdown: root.markdown });
  storage.close();
  const reopened = openStorage(dir);
  try {
    const service = new Documents(reopened.documents);
    expect(service.restore(owner, root.id, input)).toEqual(third);
    expect(service.history(owner, root.id, {}).items).toEqual([
      { ...summary(third), restoredFrom: 1, restoreReason: input.reason }, summary(second), summary(root),
    ]);
  } finally {
    reopened.close();
  }
});
