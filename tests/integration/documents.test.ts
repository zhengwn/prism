import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../../packages/database/src/sqlite.js';
import { expect, onTestFinished, test, vi } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { containerWebPort } from '../../apps/server/src/gateway.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { openStorage } from '../../packages/database/src/index.js';

const endpoint = '/api/v1/documents';
const markdown = '中文\r\n\r\n- [ ] 发布\r\n\r\n| 名称 | 版本 |\r\n| -- | -- |\r\n| **甲** | 1 |\r\n\r\n```ts\r\nconst n = 1;\r\n```\r\n';
const input = (title = '项目', parentId: string | null = null) =>
  ({ title, markdown, parentId, requestId: randomUUID(), baseVersion: 0 });

async function fixture(publishedPort?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'prism-pages-'));
  const storage = openStorage(dir);
  const app = buildApp({ storage, containerWebPort: containerWebPort({
    PRISM_SERVER_CONTAINER: '1', PRISM_CONTAINER_WEB_PORT: publishedPort,
  }) });
  const db = new Database(join(dir, 'prism.db'));
  onTestFinished(async () => {
    db.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const owner = new OwnerAuth(storage.auth);
  const auth = await owner.authenticate('setup', { code: owner.issueCode('setup'), username: 'owner', password: randomUUID() });
  if (typeof auth === 'string') throw Error(auth);
  const headers = { host: 'localhost:8787', origin: 'http://localhost:8787', 'x-prism-request': 'web',
    cookie: 'prism_session=' + auth.token };
  const read = (suffix = '') => app.inject({ url: endpoint + suffix, headers });
  const write = (payload: object, id?: string) => app.inject({ url: endpoint + (id ? '/' + id : ''),
    method: id ? 'PATCH' : 'POST', payload, headers });
  return { storage, app, db, read, write, owner, token: auth.token, user: storage.auth.owner()!.id, dir };
}

test.each(['18788', '19888', '80'])('container reading links use the published loopback port %s, independent of request Host',
  async port => {
    const { read, write } = await fixture(port);
    const origin = new URL('http://127.0.0.1:' + port).origin;
    const target = (await write(input('Target'))).json();
    const other = (await write(input('Unrelated'))).json();
    const report = (await write({ ...input('Report'), markdown:
      '[pin](' + origin + '/#doc/' + target.id + '/revisions/1) [other](http://127.0.0.1:8787/#doc/' + other.id + ')' })).json();
    const refs = (await read('/' + report.id + '/references')).json();
    expect(refs.readingOrigin).toBe(origin);
    expect(refs.links).toMatchObject([{ documentId: target.id, version: 1 }]);
    expect((await read('/' + target.id + '/references')).json().backlinks).toMatchObject([{ documentId: report.id }]);
    expect((await read('/' + other.id + '/references')).json().backlinks).toEqual([]);
    expect((await read('/' + target.id + '/revisions/1')).json().readingOrigin).toBe(origin);
  });

test('only a live session can read or write, and executable-looking Markdown remains data', async () => {
  const { app, write, read, owner, token, user, db } = await fixture();
  expect((await app.inject(endpoint)).statusCode).toBe(401);
  expect((await write({ ...input(), ownerId: user })).statusCode).toBe(400);
  const root = (await write(input())).json();
  const child = (await write(input('Atlas', root.id))).json();
  expect((await read('/' + child.id)).json()).toEqual({ ...child, authorId: user, parentId: root.id, markdown });
  expect(db.prepare('SELECT access FROM documents ORDER BY seq').all()).toEqual([{ access: 'private' }, { access: 'inherit' }]);
  expect((await read('?parentId=' + root.id)).json().items[0]).not.toHaveProperty('markdown');
  expect((await read()).json().items[0].hasChildren).toBe(true);
  expect((await write({ ...input(), baseVersion: 1, parentId: child.id }, root.id)).statusCode).toBe(400);
  expect(() => db.prepare("UPDATE documents SET parent_id=?, access='inherit' WHERE id=?").run(child.id, root.id))
    .toThrow(/cycle/);
  owner.logout(token);
  expect((await read('/' + root.id)).statusCode).toBe(401);
  expect((await write(input())).statusCode).toBe(401);
});

test('only the owner can request the current root-to-parent titles alongside the leaf', async () => {
  const { read, write, storage, user } = await fixture();
  const root = (await write(input())).json();
  const parent = (await write(input('Atlas', root.id))).json();
  const child = (await write(input('记录', parent.id))).json();
  const detail = async (id: string) => (await read('/' + id + '?ancestors=1')).json();
  expect(await detail(root.id)).toEqual({ page: root, ancestors: [] });
  await write({ requestId: randomUUID(), baseVersion: 1, title: '新标题' }, root.id);
  expect(await detail(child.id)).toEqual({ page: child, ancestors: [
    { id: root.id, title: '新标题' }, { id: parent.id, title: 'Atlas' },
  ] });
  const docs = new Documents(storage.documents);
  const agents = new Agents(storage.agents);
  const reader = agents.authenticate(agents.create(user, { name: 'Reader', rootId: parent.id }).apiKey);
  expect(() => docs.readPath(reader, child.id)).toThrow('forbidden');
  const preview = docs.tree.preview(user, parent.id, { parentId: null });
  docs.tree.apply(user, parent.id, 'move', { requestId: randomUUID(), parentId: null, acceptExpansion: false,
    treeVersion: preview.treeVersion, baseVersion: preview.baseVersion, previewToken: preview.previewToken });
  expect(await detail(child.id)).toEqual({ page: child, ancestors: [{ id: parent.id, title: 'Atlas' }] });
});

test('a move and rename between detail and ancestor reads cannot manufacture a path that never existed', async () => {
  const { dir, storage, user, write, read } = await fixture();
  const root = (await write(input('old parent'))).json();
  const child = (await write(input('child', root.id))).json();
  const other = openStorage(dir, { create: false });
  const concurrent = new Documents(other.documents);
  const ancestors = storage.documents.ancestors;
  const spy = vi.spyOn(storage.documents, 'ancestors').mockImplementationOnce((library, parent) => {
    const { baseVersion, treeVersion, previewToken } = concurrent.tree.preview(user, child.id, { parentId: null });
    concurrent.tree.apply(user, child.id, 'move', { requestId: randomUUID(), baseVersion, treeVersion, previewToken,
      parentId: null, acceptExpansion: false });
    concurrent.write(user, root.id, { requestId: randomUUID(), baseVersion: 1, title: 'renamed after move' });
    return ancestors(library, parent);
  });
  try {
    const path = '/' + child.id + '?ancestors=1';
    expect((await read(path)).json()).toEqual({ page: child, ancestors: [{ id: root.id, title: 'old parent' }] });
    expect(spy).toHaveBeenCalledOnce();
    expect((await read(path)).json()).toEqual({ page: { ...child, parentId: null }, ancestors: [] });
  } finally {
    spy.mockRestore();
    other.close();
  }
});

test('recent changes read one ancestor chain for siblings and never load the entire document tree', async () => {
  const { storage, user } = await fixture();
  const docs = new Documents(storage.documents);
  const root = docs.write(user, null, input('Root'));
  const folder = docs.write(user, null, input('Folder', root.id));
  for (const title of ['first', 'second', 'third']) docs.write(user, null, input(title, folder.id));
  const snapshot = vi.spyOn(storage.documents.tree, 'snapshot');
  const ancestors = vi.spyOn(storage.documents, 'ancestors');
  const changes = docs.reviews.changes(user, { latest: '1', rootId: root.id });
  expect(changes.items).toHaveLength(5);
  for (const item of changes.items.filter(row => ![root.id, folder.id].includes(row.documentId))) {
    expect(item.path).toEqual([{ id: root.id, title: root.title }, { id: folder.id, title: folder.title }]);
  }
  expect(snapshot).not.toHaveBeenCalled();
  expect(ancestors).toHaveBeenCalledTimes(2);
  expect(() => docs.reviews.changes(user, { rootId: 'absent' })).toThrow('missing');
});

test('pages and pagination cursors cannot cross libraries or reveal a hidden parent', async () => {
  const { storage, db, read, write } = await fixture();
  db.exec("INSERT INTO users(id,username,credential) VALUES('other','other','disabled')");
  const service = new Documents(storage.documents);
  const foreign = service.write('other', null, input('hidden'));
  const missing = await read('/' + randomUUID());
  expect(missing.statusCode).toBe(404);
  for (const r of [await read('/' + foreign.id), await read('/' + foreign.id + '?ancestors=1'), await read('?parentId=' + foreign.id),
    await read('?after=' + foreign.id), await write(input('x', foreign.id)),
    await write({ title: 'x', requestId: randomUUID(), baseVersion: 1 }, foreign.id)]) {
    expect([r.statusCode, r.body]).toEqual([404, missing.body]);
  }
  const a = (await write(input('A'))).json();
  const b = (await write(input('B'))).json();
  const child = (await write(input('child', b.id))).json();
  const first = (await read('?limit=1')).json();
  expect(first.next).toBe(a.id);
  const next = (await read('?limit=1&after=' + first.next)).json();
  expect(next.items.map((item: { id: string }) => item.id)).toEqual([b.id]);
  expect(next.next).toBeNull();
  expect((await read('?after=' + child.id)).statusCode).toBe(404);
  expect((await read('?limit=101')).statusCode).toBe(400);
});

test('same request returns the original revision, conflicting edits never replace a newer one', async () => {
  const { read, write, db, storage, user, dir } = await fixture();
  const create = input();
  const first = await write(create);
  expect(first.statusCode).toBe(201);
  const { id } = first.json();
  const update = { requestId: randomUUID(), baseVersion: 1, title: '新标题' };
  const saved = (await write(update, id)).json();
  expect(saved).toMatchObject({ version: 2, markdown, title: update.title });
  expect((await write(create)).json()).toEqual(first.json());
  expect((await write({ ...create, title: 'different' })).statusCode).toBe(409);
  const stale = await write({ ...update, requestId: randomUUID(), title: 'draft' }, id);
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toEqual({ error: 'conflict', latest: saved });
  expect((await write({ requestId: randomUUID(), baseVersion: 2, markdown: '' }, id)).json().markdown).toBe('');
  expect((await write(update, id)).json()).toEqual(saved);
  expect((await read('/' + id)).json().version).toBe(3);
  expect(db.prepare('SELECT count(*) AS n FROM revisions').get()?.n).toBe(3);
  storage.close();
  const restart = openStorage(dir);
  try {
    const service = new Documents(restart.documents);
    expect(service.write(user, null, create)).toEqual(first.json());
    expect(service.read(user, id)).toMatchObject({ version: 3, markdown: '' });
  } finally {
    restart.close();
  }
});

test('legacy owner and connection receipts retain distinct namespaces shared across operations', async () => {
  const { storage, db, user } = await fixture();
  const docs = new Documents(storage.documents);
  const root = docs.write(user, null, input('Atlas'));
  const agents = new Agents(storage.agents);
  const { connection, apiKey } = agents.create(user, { rootId: root.id, access: 'write', name: 'Editor' });
  const actor = agents.authenticate(apiKey);
  const requestId = 'same-id';
  const confirmation = docs.reviews.confirm(user, root.id, { requestId, baseVersion: 1 });
  const source = { requestId, baseVersion: 0, documentId: root.id, documentVersion: 1, title: 'Note', text: 'Evidence' };
  const saved = docs.sources.write(actor, null, source);
  const rows = db.prepare('SELECT request_id,fingerprint FROM tree_requests ORDER BY request_id').all();
  const hash = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  expect(rows).toEqual([
    { request_id: 'agent:' + connection.id + ':' + requestId, fingerprint: hash(['collect', null, 0, root.id, 1,
      { title: 'Note', author: '', published: '', url: '', text: 'Evidence' }, []]) },
    { request_id: requestId, fingerprint: hash(['confirm-revision', root.id, 1]) },
  ]);
  const reopened = new Documents(storage.documents);
  expect(reopened.reviews.confirm(user, root.id, { requestId, baseVersion: 1 })).toEqual(confirmation);
  expect(reopened.sources.write(actor, null, source)).toEqual(saved);
  expect(() => reopened.write(actor, root.id, { requestId, baseVersion: 1, append: 'different' })).toThrow('request_reused');
  expect(() => reopened.templates.write(user, null, { requestId, baseVersion: 0, name: 'Template', markdown: '' }))
    .toThrow('request_reused');
  agents.revoke(user, connection.id);
  expect(() => reopened.sources.write(actor, null, source)).toThrow('unauthorized');
});

test('failed revision insert rolls back head, history and request, rejects invalid writes', async () => {
  const { write, read, db } = await fixture();
  for (const payload of [{ ...input(), requestId: '' }, { ...input(), baseVersion: 3 },
    input(' '), { ...input(), markdown: 'x\0y' }, { ...input(), markdown: '文'.repeat(180000) }]) {
    expect((await write(payload)).statusCode).toBe(400);
  }
  const initial = (await write(input())).json();
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON revisions BEGIN SELECT RAISE(ABORT, 'private message'); END");
  const change = { baseVersion: 1, requestId: randomUUID(), markdown: '保留草稿' };
  const failed = await write(change, initial.id);
  expect(failed.statusCode).toBe(503);
  expect(failed.body).not.toContain('private message');
  expect((await read('/' + initial.id)).json()).toEqual(initial);
  expect((await write(input())).statusCode).toBe(503);
  expect((await read()).json().items).toHaveLength(1);
  db.exec('DROP TRIGGER fail');
  expect((await write(change, initial.id)).json().version).toBe(2);
});
