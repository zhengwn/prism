import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import type {
  AgentAccess, IssuedKey, LibraryPage, Property, Template, TemplateWrite,
} from '../../packages/contracts/src/index.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { backupStorage, openStorage, restoreStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';

const templates = '/api/v1/templates';
const documents = '/api/v1/documents';
const list = 'prism_list_templates';
const detail = 'prism_get_template';
const create = 'prism_create_document';
const read = 'prism_read_document';
const update = 'prism_update_document';
const unavailable = { code: 'unavailable' };
const properties: Property[] = [
  { name: '系统', state: 'value', value: 'macOS' },
  { name: '负责人', state: 'unset' },
  { name: 'Windows', state: 'unverified' },
  { name: '升级', state: 'not_applicable' },
];

function input(changes: Partial<TemplateWrite> = {}): TemplateWrite {
  return {
    name: '项目复盘', description: '记录真实验证范围', fields: ['系统', '负责人'],
    markdown: '## 验证范围\r\n\r\n- [ ] 首次启动  \r\n', agentIds: [], baseVersion: 0, requestId: randomUUID(),
    ...changes,
  };
}

function pointer({ id, version }: Template) {
  return { id, version };
}

function result<T>(body: string) {
  return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body) as {
    result?: { isError?: boolean; structuredContent: T }; error?: unknown;
  };
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'prism-templates-'));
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
    username: 'owner', password: randomUUID(), code: auth.issueCode('setup'),
  });
  if (typeof login === 'string') throw new Error('Fixture setup failed');
  const owner = storage.auth.owner()!.id;
  const docs = new Documents(storage.documents);
  const agents = new Agents(storage.agents);
  const root = docs.write(owner, null, { requestId: 'root', title: 'Atlas', baseVersion: 0 });
  const issue = (access: AgentAccess) => agents.create(owner, { rootId: root.id, name: access, access });
  const host = '127.0.0.1:8787';
  const headers = { host, cookie: 'prism_session=' + login.token, origin: 'http://' + host, 'x-prism-request': 'web' };
  const get = (url: string, extra = {}) => app.inject({ url, headers: { ...headers, ...extra } });
  const post = (url: string, payload: object, extra = {}) =>
    app.inject({ method: 'POST', url, payload, headers: { ...headers, ...extra } });
  const patch = (url: string, payload: object) => app.inject({ method: 'PATCH', url, payload, headers });
  async function save(value: TemplateWrite, id?: string) {
    const response = await (id ? patch(templates + '/' + id, value) : post(templates, value));
    expect(response.statusCode).toBe(id ? 200 : 201);
    expect(response.headers['cache-control']).toContain('no-store');
    return response.json<Template>();
  }
  const rpc = (agent: IssuedKey, name: string, args: object = {}) => app.inject({
    method: 'POST', url: '/mcp', remoteAddress: '127.0.0.1',
    headers: { host, accept: 'application/json, text/event-stream', authorization: 'Bearer ' + agent.apiKey },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  async function call<T = unknown>(agent: IssuedKey, name: string, args: object = {}): Promise<T> {
    const response = await rpc(agent, name, args);
    expect(response.statusCode).toBe(200);
    expect(response.body.includes(agent.apiKey)).toBe(false);
    const reply = result<T>(response.body);
    if (!reply.result || reply.error) throw new Error('Missing MCP tool result');
    return reply.result.structuredContent;
  }
  return { dir, db, owner, docs, agents, root, issue, get, post, patch, save, rpc, call };
}

test('a body or title edit cannot reinitialize cleared fields from the same template', async () => {
  const { save, docs, owner, patch } = await fixture();
  const first = await save(input({ fields: ['Windows'] }));
  const template = pointer(first);
  const doc = docs.write(owner, null, { requestId: randomUUID(), title: '验证', template, baseVersion: 0 });
  const edit = async (baseVersion: number, fields: object) => {
    const result = await patch(documents + '/' + doc.id, { template, baseVersion, requestId: randomUUID(), ...fields });
    expect(result.statusCode).toBe(200);
    return result.json<LibraryPage>();
  };
  expect(doc.properties).toEqual([{ name: 'Windows', state: 'unset' }]);
  expect((await edit(1, { properties: [] })).properties).toBeUndefined();
  expect((await edit(2, { markdown: '仅验证测试机 A' })).properties).toBeUndefined();
  expect((await edit(3, { title: '补充验证' })).properties).toBeUndefined();
  expect(docs.reviews.changes(owner).items.find(row => row.version === 3)?.changes).toEqual(['body']);
  expect((await docs.discovery.run(owner, { property: { name: 'Windows' } })).total).toBe(0);
  const next = await save(input({ baseVersion: 1, fields: ['Linux'] }), first.id);
  expect((await edit(4, { template: pointer(next) })).properties).toEqual([{ name: 'Linux', state: 'unset' }]);
  docs.restore(owner, doc.id, { requestId: randomUUID(), baseVersion: 5, sourceVersion: 2 });
  expect((await edit(6, { title: '已恢复' })).properties).toBeUndefined();
});

test('templates default to private, enforce the owner session and hide foreign grants, versions and cursors', async () => {
  const { get, post, patch, db, docs, agents, issue, call } = await fixture();
  const writer = issue('write');
  const reader = agents.authenticate(writer.apiKey);
  const minimal = { name: '仅本人可用', markdown: '个人复盘', requestId: randomUUID(), baseVersion: 0 };
  expect((await post(templates, minimal, { cookie: '' })).statusCode).toBe(401);
  expect((await post(templates, minimal, { origin: 'https://example.invalid' })).statusCode).toBe(403);
  const response = await post(templates, minimal);
  expect(response.statusCode).toBe(201);
  const own = response.json<Template>();
  expect(own).toMatchObject({ agentIds: [], fields: [], version: 1 });
  for (const url of [templates, templates + '/agents', templates + '/' + own.id]) {
    expect((await get(url, { cookie: '', authorization: 'Bearer ' + writer.apiKey })).statusCode).toBe(401);
  }
  expect(() => docs.templates.write(reader, null, input())).toThrow('forbidden');
  expect(() => docs.templates.connections(reader)).toThrow('forbidden');
  expect(await call(writer, list)).toEqual({ items: [], nextCursor: null });
  expect(await call(writer, detail, { template_id: own.id })).toEqual(unavailable);

  db.exec("INSERT INTO users(id, username, credential) VALUES ('other', 'Other', 'disabled')");
  const foreignRoot = docs.write('other', null, { requestId: 'root', title: 'Other', baseVersion: 0 });
  const foreign = docs.templates.write('other', null, input({ name: '隐藏模板' }));
  const agent = agents.create('other', { name: 'Other', rootId: foreignRoot.id });
  expect((await get(templates + '/agents')).json()).toEqual({ items: [{ id: writer.connection.id, name: 'write' }] });
  const absent = await get(templates + '/missing');
  expect(absent.statusCode).toBe(404);
  for (const denied of [
    await get(templates + '/' + foreign.id + '?version=1'),
    await get(templates + '?after=' + foreign.id),
    await patch(templates + '/' + foreign.id, input({ baseVersion: 1 })),
    await post(templates, input({ agentIds: [agent.connection.id] })),
    await post(documents, { title: '文档', requestId: randomUUID(), baseVersion: 0, template: pointer(foreign) }),
  ]) expect([denied.statusCode, denied.body]).toEqual([404, absent.body]);
  expect(await call(writer, detail, { template_id: foreign.id })).toEqual(unavailable);
  expect(await call(writer, list, { cursor: foreign.id })).toEqual(unavailable);
  expect((await get(templates)).json().items).toMatchObject([{ id: own.id }]);
});

test('template revisions are optimistic and idempotent and share owner request IDs with pages and tree edits', async () => {
  const { get, post, patch, save, owner, docs, root, issue } = await fixture();
  const firstInput = input();
  const first = await save(firstInput);
  const url = templates + '/' + first.id;
  const attempts = ['方案一', '方案二'].map(name => input({ name, baseVersion: 1 }));
  const responses = await Promise.all(attempts.map(body => patch(url, body)));
  expect(responses.map(response => response.statusCode).sort()).toEqual([200, 409]);
  const winner = responses.findIndex(response => response.statusCode === 200);
  const latest = responses[winner]!.json<Template>();
  expect(latest).toMatchObject({ id: first.id, name: attempts[winner]!.name, version: 2 });
  expect(responses[1 - winner]!.json()).toEqual({ error: 'conflict', latest });
  expect(await save(attempts[winner]!, first.id)).toEqual(latest);
  expect(await save(firstInput)).toEqual(first);
  expect((await get(url + '?version=1')).json()).toEqual(first);
  expect((await get(url)).json()).toEqual(latest);
  const agentId = issue('read').connection.id;
  const { treeVersion, baseVersion } = docs.tree.permissions(owner, root.id);
  const rule = { treeVersion, baseVersion, setting: 'none', agentId, requestId: 'rule' };
  const permissions = documents + '/' + root.id + '/permissions';
  expect((await post(permissions, rule)).statusCode).toBe(200);
  for (const conflict of [
    await post(templates, { ...firstInput, markdown: '改用其他内容' }),
    await post(templates, input({ requestId: 'root' })),
    await post(templates, input({ requestId: rule.requestId })),
    await post(permissions, { ...rule, requestId: firstInput.requestId }),
    await post(documents, { title: '碰撞', requestId: firstInput.requestId, baseVersion: 0 }),
  ]) {
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json()).toEqual({ error: 'request_reused' });
  }
});

test('only the latest shared definition is discoverable, with cursor filtering and per-connection revocation', async () => {
  const { save, issue, call, rpc, get, agents, owner, post } = await fixture();
  const a = issue('read');
  const b = issue('create');
  const shared = await save(input({ agentIds: [b.connection.id, a.connection.id] }));
  const hidden = await save(input({ name: '私有' }));
  const next = await save(input({ name: '第二份', agentIds: [a.connection.id] }));
  const page = await call<{ nextCursor: string }>(a, list, { limit: 1 });
  const summaries = [shared, next].sort((x, y) => x.id.localeCompare(y.id)).map(({ id, name, version, description }) =>
    ({ templateId: id, name, version, description }));
  expect(page).toEqual({ items: [summaries[0]], nextCursor: summaries[0]!.templateId });
  expect(await call(a, list, { cursor: page.nextCursor })).toEqual({ items: [summaries[1]], nextCursor: null });
  expect(await call(a, list, { cursor: hidden.id })).toEqual(unavailable);
  const args = { template_id: shared.id };
  expect(await call(b, detail, args)).toEqual({
    templateId: shared.id, version: 1, name: shared.name, body: shared.markdown,
    description: shared.description, fields: shared.fields,
  });
  const updated = await save(input({ baseVersion: 1, markdown: '新模板', agentIds: [a.connection.id] }), shared.id);
  expect(await call(a, detail, { ...args, version: 1 })).toEqual(unavailable);
  expect(await call(a, detail, args)).toMatchObject({ version: 2, body: updated.markdown });
  expect(await call(b, detail, args)).toEqual(unavailable);
  expect(await call(b, list)).toEqual({ items: [], nextCursor: null });
  expect((await get(templates + '/' + shared.id + '?version=1')).json()).toEqual(shared);
  const session = agents.authenticate(a.apiKey);
  agents.revoke(owner, a.connection.id);
  expect((await rpc(a, detail, args)).statusCode).toBe(401);
  expect(() => session.authorize()).toThrow('unauthorized');
  expect((await get(templates + '/' + shared.id)).json().agentIds).toEqual([]);
  expect((await post(templates, input({ agentIds: [a.connection.id] }))).statusCode).toBe(404);
});

test('template snapshots initialize documents and metadata survives title-only edits, history and restore', async () => {
  const { post, patch, get, save, issue, call, owner, docs, root } = await fixture();
  const reader = issue('read');
  const first = await save(input());
  const template = pointer(first);
  const tags = ['安装', '测试'];
  const applied = { requestId: randomUUID(), parentId: root.id, baseVersion: 0, title: '测试机', template, tags };
  const created = await post(documents, applied);
  expect(created.statusCode).toBe(201);
  const page = created.json<LibraryPage>();
  const defaults = first.fields.map(name => ({ name, state: 'unset' }));
  expect(page).toMatchObject({ template, markdown: first.markdown, properties: defaults, tags, version: 1 });
  await save(input({ baseVersion: 1, markdown: '新正文', fields: ['其他字段'] }), first.id);
  const url = documents + '/' + page.id;
  expect((await get(url)).json()).toEqual(page);
  expect((await post(documents, applied)).json()).toEqual(page);
  const second = await patch(url, { requestId: 'properties', baseVersion: 1, properties });
  expect(second.statusCode).toBe(200);
  const next = await patch(url, { requestId: 'rename', baseVersion: 2, title: '更正标题' });
  expect(next.json()).toMatchObject({ title: '更正标题', version: 3, properties, tags, markdown: first.markdown, template });
  const reset = await patch(url, { requestId: 'clear', baseVersion: 3, properties: [], tags: [], markdown: '更正正文' });
  expect(reset.json()).toMatchObject({ version: 4, markdown: '更正正文' });
  expect(reset.json()).not.toHaveProperty('properties');
  expect(reset.json()).not.toHaveProperty('tags');
  const restore = { requestId: 'restore', baseVersion: 4, sourceVersion: 3 };
  const restored = await post(url + '/restore', restore);
  expect(restored.json()).toMatchObject({ version: 5, template, properties, tags, markdown: first.markdown, title: '更正标题' });
  expect((await post(url + '/restore', restore)).json()).toEqual(restored.json());
  expect((await get(url + '/revisions/1')).json()).toMatchObject({ version: 1, properties: defaults, tags, template });
  const visible = await call(reader, read, { document_id: page.id });
  expect(visible).toMatchObject({ revision: 5, body: first.markdown, properties, tags });
  expect(JSON.stringify(visible)).not.toContain(first.id);
  expect(docs.read(owner, page.id).template).toEqual(template);
  expect(await call(reader, detail, { template_id: first.id })).toEqual(unavailable);
});

test('MCP requires both template access and document rights and retries survive later template changes', async () => {
  const { save, call, rpc, issue, docs, owner, root } = await fixture();
  const writer = issue('write');
  const reader = issue('read');
  const other = issue('create');
  const first = await save(input({ agentIds: [writer.connection.id] }));
  const args = { request_id: 'initial', parent_id: root.id, template: pointer(first), tags: ['初版'] };
  expect(await call(other, create, args)).toEqual(unavailable);
  const privatePage = docs.write(owner, null, { title: '私人', requestId: 'private', baseVersion: 0 });
  expect(await call(writer, create, { ...args, parent_id: privatePage.id })).toEqual(unavailable);
  const created = await call<{ documentId: string }>(writer, create, args);
  expect(created).toMatchObject({ state: 'accepted', revision: 1 });
  const document_id = created.documentId;
  const defaults = first.fields.map(name => ({ name, state: 'unset' }));
  expect(docs.read(owner, document_id)).toMatchObject({
    title: first.name, markdown: first.markdown, template: pointer(first), authorId: writer.connection.id,
    tags: ['初版'], properties: defaults,
  });
  const explicit = await call<{ documentId: string }>(writer, create, {
    ...args, request_id: 'explicit', body: '另一个标题\n正文', properties,
  });
  expect(docs.read(owner, explicit.documentId)).toMatchObject({ title: '另一个标题', properties });
  await save(input({ baseVersion: 1, name: '未分享的新版', markdown: '不追改既有内容' }), first.id);
  expect(await call(writer, detail, { template_id: first.id })).toEqual(unavailable);
  expect(await call(writer, create, { ...args, request_id: 'fresh' })).toEqual(unavailable);
  expect(await call(writer, create, args)).toEqual(created);
  expect(docs.list(owner, { parentId: root.id }).items).toHaveLength(2);

  const tags = ['已修订'];
  const change = { document_id, request_id: 'replace', base_revision: 1, changes: { properties, tags } };
  const denied = result((await rpc(reader, update, change)).body);
  expect(denied.error || denied.result?.isError).toBeTruthy();
  expect(docs.read(owner, document_id).version).toBe(1);
  const saved = await call(writer, update, change);
  expect(saved).toEqual({
    state: 'accepted', documentId: document_id, revision: 2,
    url: 'http://127.0.0.1:8787/#doc/' + document_id + '/revisions/2',
    referencePath: '#doc/' + document_id + '/revisions/2',
  });
  expect(await call(writer, update, change)).toEqual(saved);
  expect(await call(writer, update, { ...change, changes: { tags: [] } })).toEqual({ code: 'request_conflict' });
  expect(await call(writer, update, { ...change, request_id: 'stale' })).toMatchObject({ code: 'revision_conflict' });
  const visible = await call(reader, read, { document_id });
  expect(visible).toMatchObject({ revision: 2, tags, properties, body: first.markdown });
  expect(visible).not.toHaveProperty('template');
  expect(JSON.stringify(visible)).not.toContain(first.id);
  expect(docs.read(owner, document_id).template).toEqual(pointer(first));
});

test('invalid field states, duplicate names and oversized content never create revisions', async () => {
  const { get, post, patch, issue, root } = await fixture();
  const id = issue('read').connection.id;
  for (const invalid of [
    { ownerId: 'other' }, { fields: ['已填写', ' 已填写 '] }, { agentIds: [id, id] },
    { fields: Array.from({ length: 33 }, (_, i) => String(i)) }, { markdown: '字'.repeat(22000) },
    { name: '' }, { description: '多行\n描述' }, { markdown: '\0' },
  ]) expect((await post(templates, { ...input(), ...invalid })).statusCode).toBe(400);
  expect((await get(templates)).json()).toEqual({ items: [], next: null });
  expect((await get(templates + '?limit=101')).statusCode).toBe(400);
  const url = documents + '/' + root.id;
  for (const invalid of [
    { tags: ['重复', ' 重复 '] }, { tags: [' '] }, { tags: ['x'.repeat(65)] },
    { properties: [{ name: '字段', state: 'unset', value: '伪造' }] },
    { properties: [{ name: '字段', state: 'unknown' }] },
    { properties: [{ name: '字段', state: 'value', value: '' }] },
    { properties: [properties[0], properties[0]] }, { template: { id: 'other', version: 0 } },
  ]) expect((await patch(url, { ...invalid, baseVersion: 1, requestId: randomUUID() })).statusCode).toBe(400);
  expect((await get(url)).json()).toEqual(root);
});

test('failed grant or metadata insertion rolls back content, authorization and the request record', async () => {
  const { db, get, post, patch, issue, save, root, call } = await fixture();
  const reader = issue('read');
  const body = input({ agentIds: [reader.connection.id] });
  db.exec("CREATE TRIGGER fail_grant AFTER INSERT ON template_grants BEGIN SELECT RAISE(ABORT, 'private failure'); END");
  const failed = await post(templates, body);
  expect(failed.statusCode).toBe(503);
  expect(failed.json()).toEqual({ error: 'unavailable' });
  expect((await get(templates)).json().items).toEqual([]);
  expect(db.prepare('SELECT 1 FROM template_grants').get()).toBeUndefined();
  expect(db.prepare('SELECT 1 FROM tree_requests WHERE request_id=?').get(body.requestId)).toBeUndefined();
  db.exec('DROP TRIGGER fail_grant');
  const template = await save(body);
  expect(await call(reader, detail, { template_id: template.id })).toMatchObject({ version: 1 });

  db.exec("CREATE TRIGGER fail_metadata AFTER INSERT ON revision_metadata BEGIN SELECT RAISE(ABORT, 'private failure'); END");
  const url = documents + '/' + root.id;
  const change = { title: '更名', markdown: '正文', properties, tags: ['发布'], requestId: 'change', baseVersion: 1 };
  const rejected = await patch(url, change);
  expect(rejected.statusCode).toBe(503);
  expect(rejected.json()).toEqual({ error: 'unavailable' });
  expect((await get(url)).json()).toEqual(root);
  expect(db.prepare('SELECT 1 FROM revision_metadata').get()).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM revisions WHERE request_id='change'").get()).toBeUndefined();
  db.exec('DROP TRIGGER fail_metadata');
  expect((await patch(url, change)).json()).toMatchObject({ version: 2, properties, tags: change.tags });
});

test('backup recovery retains template editions and document metadata without reinstating any connection', async () => {
  const { dir, save, issue, post, owner, docs, root, db } = await fixture();
  const reader = issue('read');
  const first = await save(input({ agentIds: [reader.connection.id] }));
  const second = await save(input({ baseVersion: 1, name: '新版', agentIds: [reader.connection.id] }), first.id);
  const page = (await post(documents, {
    title: '复盘', template: pointer(first), properties, tags: ['备份'], baseVersion: 0, requestId: 'old',
  })).json<LibraryPage>();
  expect(page).toMatchObject({ version: 1, template: pointer(first), markdown: first.markdown, properties });
  docs.write(owner, page.id, { requestId: 'edit', baseVersion: 1, tags: ['更正'] });
  const latest = docs.restore(owner, page.id, { requestId: 'restore', baseVersion: 2, sourceVersion: 1 });
  const destination = join(dir, 'restored');
  restoreStorage(backupStorage(dir), destination);
  const restored = openStorage(destination);
  try {
    const library = new Documents(restored.documents);
    const manager = new Agents(restored.agents);
    expect(() => manager.authenticate(reader.apiKey)).toThrow('unauthorized');
    expect(library.templates.get(owner, first.id, 1)).toEqual({ ...first, agentIds: [] });
    expect(library.templates.get(owner, first.id)).toEqual({ ...second, agentIds: [] });
    expect(library.read(owner, page.id)).toEqual(latest);
    expect(library.revision(owner, page.id, '1')).toMatchObject({ properties, tags: ['备份'], template: pointer(first) });
    const replacement = manager.create(owner, { name: 'read', rootId: root.id });
    expect(library.templates.list(manager.authenticate(replacement.apiKey))).toEqual({ items: [], next: null });
  } finally {
    restored.close();
  }
  db.exec("UPDATE revision_metadata SET tags='[]' WHERE version=3");
  expect(() => backupStorage(dir)).toThrow(/metadata does not match/);
});
