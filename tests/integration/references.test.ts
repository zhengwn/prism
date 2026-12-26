import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { openStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';
import type { PageReferences, PageSetting } from '../../packages/contracts/src/index.js';

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'prism-reference-api-'));
  const storage = openStorage(dir);
  const db = new Database(join(dir, 'prism.db'));
  const app = buildApp({ storage, localMcp: true });
  onTestFinished(async () => {
    db.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const auth = new OwnerAuth(storage.auth);
  const session = await auth.authenticate('setup', {
    username: 'tester', code: auth.issueCode('setup'), password: randomUUID(),
  });
  if (typeof session === 'string') throw new Error('Unexpected setup failure');
  const owner = storage.auth.owner()!.id;
  const docs = new Documents(storage.documents);
  const agents = new Agents(storage.agents);
  const add = (title: string, markdown = '', parentId: string | null = null) =>
    docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title, parentId, markdown });
  const root = add('Atlas');
  const reader = agents.create(owner, { rootId: root.id, name: 'Reader' });
  const actor = agents.authenticate(reader.apiKey);
  const visible = (id: string, setting: PageSetting) => {
    const { baseVersion, treeVersion } = docs.tree.permissions(owner, id);
    docs.tree.apply(owner, id, 'permissions', {
      agentId: reader.connection.id, requestId: randomUUID(), setting, treeVersion, baseVersion,
    });
  };
  const host = '127.0.0.1:8787';
  const get = (path: string, cookie = 'prism_session=' + session.token) =>
    app.inject({ url: '/api/v1/documents/' + path, headers: { host, cookie } });
  async function call(document_id: string, args: object = {}, name = 'prism_list_references') {
    const response = await app.inject({
      url: '/mcp', method: 'POST', remoteAddress: '127.0.0.1', headers: {
        host, accept: 'application/json, text/event-stream', authorization: 'Bearer ' + reader.apiKey,
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { document_id, ...args } } },
    });
    expect(response.statusCode).toBe(200);
    return JSON.parse(response.body.match(/^data: (.+)$/m)?.[1] ?? response.body).result.structuredContent;
  }
  return { root, actor, docs, owner, add, visible, get, call, db, storage };
}

test('owner title lookup keeps equal names distinct and neither endpoint trusts another library', async () => {
  const { docs, owner, root, actor, add, get, db } = await fixture();
  const first = add('验收记录', '正文甲', root.id);
  const otherRoot = add('Boreal');
  const second = add('验收记录', '正文乙', otherRoot.id);
  db.exec("INSERT INTO users(id, username, credential) VALUES('other','other','disabled')");
  const hidden = docs.write('other', null, {
    title: '验收记录', markdown: '# Private', requestId: randomUUID(), baseVersion: 0,
  });
  const query = 'lookup?query=' + encodeURIComponent('验收') + '&limit=1';
  const batch = (await get(query)).json();
  expect(batch.items).toEqual([{ id: first.id, title: first.title, version: 1, path: [{ id: root.id, title: root.title }] }]);
  const next = (await get(query + '&after=' + batch.next)).json();
  expect(next).toMatchObject({ items: [{ id: second.id, path: [{ title: otherRoot.title }] }], next: null });
  expect((await get(query + '&after=' + hidden.id)).statusCode).toBe(404);
  expect((await get(query, '')).statusCode).toBe(401);
  expect(() => docs.lookup(actor, {})).toThrow('forbidden');
  expect((await get(first.id + '/references', '')).statusCode).toBe(401);
  expect((await get(hidden.id + '/references')).statusCode).toBe(404);
  const source = add('引用', '[外库](#doc/' + hidden.id + ')');
  expect(docs.references(owner, source.id).links).toEqual([]);
  expect((await get(source.id + '/references?version=2')).statusCode).toBe(404);
  expect((await get(source.id + '/references?version=0')).statusCode).toBe(400);
});

test('the current reader sees only permitted links, backlinks and search text after reauthorization', async () => {
  const { root, add, visible, call, docs, owner, actor } = await fixture();
  const target = add('私有标题', '## 私有章节\n\n范围', root.id);
  const secret = add('另一份私有报告', '[报告](#doc/' + target.id + ')');
  const source = add('公开分析', '[参考](#doc/' + target.id + ')\n\n[证据][u]\n\n[u]: #doc/' + target.id, root.id);
  const list = (id: string, kind: string) => call(id, { kind });
  expect(await list(target.id, 'backlinks')).toMatchObject({ items: [{ documentId: source.id }] });
  expect(docs.references(owner, target.id).backlinks.map(item => item.documentId)).toEqual([secret.id, source.id]);
  expect(await list(source.id, 'links')).toMatchObject({ items: [{ documentId: target.id, title: target.title }] });
  visible(target.id, 'none');
  expect((await list(source.id, 'links')).items).toEqual([]);
  expect(await list(target.id, 'backlinks')).toEqual({ code: 'unavailable' });
  const page = await call(source.id, {}, 'prism_read_document');
  expect(page.body).toContain('参考');
  expect(page.body).not.toContain(target.id);
  expect(docs.search(actor, '参考').items[0]?.snippet).not.toContain(target.id);
  expect(docs.search(actor, target.id).items).toEqual([]);
  expect(docs.read(owner, source.id).markdown).toBe(source.markdown);
  visible(target.id, 'read');
  visible(source.id, 'none');
  expect((await list(target.id, 'backlinks')).items).toEqual([]);
  expect(await list(source.id, 'links')).toEqual({ code: 'unavailable' });
  visible(source.id, 'inherit');
  expect((await list(target.id, 'backlinks')).items).toHaveLength(1);
});

test('MCP reads exact section or paragraph slices and binds pagination to the page, kind, anchor and revision', async () => {
  const { root, add, call, docs, owner, visible } = await fixture();
  const section = '## 验证 🍃\r\n\r\n只测试设备 A。\r\n\r\n';
  const doc = add('结论', '前言\n\n' + section + '## 另节\n\n其他', root.id);
  const first = await call(doc.id, { kind: 'anchors', limit: 1 });
  expect(first.items).toMatchObject([{ kind: 'paragraph', label: '前言' }]);
  expect(await call(doc.id, { kind: 'links', cursor: first.nextCursor })).toEqual({ code: 'invalid_input' });
  const rest = await call(doc.id, { kind: 'anchors', cursor: first.nextCursor });
  const [heading, paragraph] = rest.items;
  expect(heading.kind).toBe('section');
  const read = (anchor_id: string, cursor?: string) =>
    call(doc.id, { anchor_id, ...(cursor && { cursor }) }, 'prism_read_document');
  const part = await call(doc.id, { anchor_id: heading.anchorId, max_chars: 7 }, 'prism_read_document');
  expect(part.body + (await read(heading.anchorId, part.nextCursor)).body).toBe(section);
  expect((await read(paragraph.anchorId)).body).toBe('只测试设备 A。');
  expect(await read(paragraph.anchorId, part.nextCursor)).toEqual({ code: 'invalid_input' });
  expect(await read('absent')).toEqual({ code: 'anchor_missing' });
  docs.write(owner, doc.id, { requestId: randomUUID(), baseVersion: 1, title: '更名' });
  expect((await read(heading.anchorId, part.nextCursor)).code).toBe('revision_conflict');
  expect((await call(doc.id, { kind: 'anchors', cursor: first.nextCursor })).code).toBe('revision_conflict');
  visible(doc.id, 'none');
  expect(await read(heading.anchorId)).toEqual({ code: 'unavailable' });
});

test('fixed and live links diverge after deletion and reunite on restoration without granting history', async () => {
  const { docs, owner, actor, root, add, get, call } = await fixture();
  const target = add('原名', '## 方法\n\n已测。', root.id);
  const anchor = docs.references(owner, target.id).anchors[1]!;
  const route = '#doc/' + target.id;
  const address = '/anchors/' + anchor.id;
  const source = add('清单', '[实时](' + route + address + ') [固定](' + route + '/revisions/1' + address + ')', root.id);
  docs.write(owner, target.id, { requestId: randomUUID(), baseVersion: 1, title: '改名', markdown: '无关内容' });
  const graph = (await get(source.id + '/references')).json<PageReferences>();
  expect(graph.links).toMatchObject([
    { documentId: target.id, revision: 2, title: '改名', missingAnchor: true },
    { documentId: target.id, revision: 1, version: 1, title: '原名', anchorLabel: '已测。' },
  ]);
  expect(() => docs.references(actor, target.id, { version: '1' })).toThrow('missing');
  expect((await call(source.id, { kind: 'links' })).items).toHaveLength(1);
  expect(await call(target.id, { anchor_id: anchor.id }, 'prism_read_document')).toEqual({ code: 'anchor_missing' });
  docs.restore(owner, target.id, { requestId: randomUUID(), baseVersion: 2, sourceVersion: 1 });
  expect((await call(target.id, { anchor_id: anchor.id }, 'prism_read_document')).body).toBe('已测。');
  expect(docs.references(owner, source.id).links[0]).toMatchObject({ revision: 3, anchorLabel: '已测。' });
  expect(docs.references(owner, target.id, { version: '2' }).anchors[0]?.id).not.toBe(anchor.id);
});

test('a failed link index write leaves the current head, metadata, anchors and retry receipt untouched', async () => {
  const { docs, owner, root, db, add } = await fixture();
  const source = add('引用', '原文');
  const before = docs.references(owner, source.id);
  const input = {
    requestId: randomUUID(), baseVersion: 1, title: '更名', tags: ['回归'], markdown: '[Atlas](#doc/' + root.id + ')',
  };
  db.exec("CREATE TRIGGER fail_link BEFORE INSERT ON revision_links BEGIN SELECT RAISE(ABORT,'fixture'); END");
  expect(() => docs.write(owner, source.id, input)).toThrow();
  expect(docs.read(owner, source.id)).toEqual(source);
  expect(docs.references(owner, source.id)).toEqual(before);
  expect(docs.references(owner, root.id).backlinks).toEqual([]);
  db.exec('DROP TRIGGER fail_link');
  const saved = docs.write(owner, source.id, input);
  expect(saved).toMatchObject({ version: 2, tags: ['回归'] });
  expect(docs.write(owner, source.id, input)).toEqual(saved);
  expect(docs.references(owner, root.id).backlinks).toHaveLength(1);
});
