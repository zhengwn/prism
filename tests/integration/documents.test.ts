import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../../packages/database/src/sqlite.js';
import { expect, onTestFinished, test } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { openStorage } from '../../packages/database/src/index.js';

const endpoint = '/api/v1/documents';
const markdown = '中文\r\n\r\n- [ ] 发布\r\n\r\n| 名称 | 版本 |\r\n| -- | -- |\r\n| **甲** | 1 |\r\n\r\n```ts\r\nconst n = 1;\r\n```\r\n';
const input = (title = '项目', parentId: string | null = null) =>
  ({ title, markdown, parentId, requestId: randomUUID(), baseVersion: 0 });

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'prism-pages-'));
  const storage = openStorage(dir);
  const app = buildApp({ storage });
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

test('pages and pagination cursors cannot cross libraries or reveal a hidden parent', async () => {
  const { storage, db, read, write } = await fixture();
  db.exec("INSERT INTO users(id,username,credential) VALUES('other','other','disabled')");
  const service = new Documents(storage.documents);
  const foreign = service.write('other', null, input('hidden'));
  const missing = await read('/' + randomUUID());
  expect(missing.statusCode).toBe(404);
  for (const r of [await read('/' + foreign.id), await read('?parentId=' + foreign.id),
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
