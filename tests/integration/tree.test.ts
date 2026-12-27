import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import type {
  AgentAccess, IssuedKey, LibraryPage, MovePreview, MoveRequest, PagePermissions, PageSetting, PermissionChange, TreeResult,
} from '../../packages/contracts/src/index.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { openStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';

const endpoint = '/api/v1/documents/';
const roots = 'prism_list_roots';
const children = 'prism_list_children';
const read = 'prism_read_document';
const search = 'prism_search_documents';
const create = 'prism_create_document';
const update = 'prism_update_document';
const unavailable = { code: 'unavailable' };
const forbidden = { code: 'forbidden' };
type Batch = { items: { documentId: string }[]; nextCursor: string | null };

function moveInput(preview: MovePreview, acceptExpansion = false): MoveRequest {
  const { to, treeVersion, baseVersion, previewToken } = preview;
  return { parentId: to?.id ?? null, treeVersion, baseVersion, previewToken, acceptExpansion, requestId: randomUUID() };
}

function rejected(response: { statusCode: number; body: string }, status: number, error: string) {
  expect(response.statusCode).toBe(status);
  expect(JSON.parse(response.body)).toMatchObject({ error });
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'prism-tree-'));
  const storage = openStorage(dir);
  const app = buildApp({ storage, localMcp: true });
  onTestFinished(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const auth = new OwnerAuth(storage.auth);
  const login = await auth.authenticate('setup', {
    username: 'owner', password: randomUUID(), code: auth.issueCode('setup'),
  });
  if (typeof login === 'string') throw new Error('Fixture setup failed');
  const host = '127.0.0.1:8787';
  const headers = { host, origin: 'http://' + host, cookie: 'prism_session=' + login.token, 'x-prism-request': 'web' };
  const get = (id: string, path = '', extra = {}) =>
    app.inject({ url: endpoint + id + path, headers: { ...headers, ...extra } });
  const post = (id: string, path: string, payload: object, extra = {}) =>
    app.inject({ url: endpoint + id + path, method: 'POST', headers: { ...headers, ...extra }, payload });
  const edit = (id: string, payload: object) => app.inject({ url: endpoint + id, method: 'PATCH', headers, payload });
  async function add(title: string, parentId: string | null = null) {
    const response = await post('', '', { title, markdown: '验收 ' + title, parentId, baseVersion: 0, requestId: randomUUID() });
    expect(response.statusCode).toBe(201);
    return response.json<LibraryPage>();
  }
  const top = await add('私有父页');
  const atlas = await add('Atlas', top.id);
  const branch = await add('清单', atlas.id);
  const detail = await add('内部细节', branch.id);
  const boreal = await add('Boreal', top.id);
  async function issue(name: string, access: AgentAccess) {
    const response = await app.inject({
      method: 'POST', url: '/api/v1/agents', headers, payload: { rootId: atlas.id, name, access },
    });
    expect(response.statusCode).toBe(201);
    return response.json<IssuedKey>();
  }
  const writer = await issue('A', 'write');
  async function permissions(id: string) {
    const response = await get(id, '/permissions');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    return response.json<PagePermissions>();
  }
  async function permissionInput(id: string, agent: IssuedKey, setting: PageSetting): Promise<PermissionChange> {
    const { treeVersion, baseVersion } = await permissions(id);
    return { agentId: agent.connection.id, setting, treeVersion, baseVersion, requestId: randomUUID() };
  }
  async function change(id: string, agent: IssuedKey, setting: PageSetting) {
    const result = await post(id, '/permissions', await permissionInput(id, agent, setting));
    expect(result.statusCode).toBe(200);
    return result.json<TreeResult>();
  }
  async function preview(id: string, parentId: string | null) {
    const result = await post(id, '/move/preview', { parentId });
    expect(result.statusCode).toBe(200);
    return result.json<MovePreview>();
  }
  const rpc = (agent: IssuedKey, name: string, args: object) => app.inject({
    url: '/mcp', method: 'POST', remoteAddress: '127.0.0.1',
    headers: { host, accept: 'application/json, text/event-stream', authorization: 'Bearer ' + agent.apiKey },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  async function call<T = unknown>(agent: IssuedKey, name: string, args: object = {}): Promise<T> {
    const response = await rpc(agent, name, args);
    expect(response.statusCode).toBe(200);
    expect(response.body.includes(agent.apiKey)).toBe(false);
    const reply = JSON.parse(response.body.match(/^data: (.+)$/m)?.[1] ?? response.body);
    expect(reply.error).toBeUndefined();
    return reply.result.structuredContent;
  }
  return { app, storage, dir, headers, get, post, edit, add, issue, permissions, permissionInput, change, preview,
    rpc, call, writer, top, atlas, branch, detail, boreal };
}

test('an exception below a hidden page is a separate paginated entry and never exposes the hidden path', async () => {
  const { add, call, writer, top, atlas, branch, detail, boreal, change } = await fixture();
  const hidden = await add('保密同级', detail.id);
  const open = await add('独立入口', detail.id);
  const chunk = await call<{ nextCursor: string }>(writer, read, { document_id: detail.id, max_chars: 1 });
  expect(chunk.nextCursor).toBeTruthy();
  await change(detail.id, writer, 'none');
  await change(open.id, writer, 'read');
  const child = await add('新增后代', open.id);
  const first = await call<Batch>(writer, roots, { limit: 1 });
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).toBeTruthy();
  const second = await call<Batch>(writer, roots, { limit: 1, cursor: first.nextCursor });
  expect(second.items).toHaveLength(1);
  expect(second.nextCursor).toBeNull();
  expect([...first.items, ...second.items]).toEqual(expect.arrayContaining([
    expect.objectContaining({ documentId: atlas.id, actions: ['read', 'createChild', 'update'] }),
    expect.objectContaining({ documentId: open.id, actions: ['read'] }),
  ]));
  const direct = await call(writer, children, { document_id: atlas.id });
  expect(direct).toMatchObject({ items: [{ documentId: branch.id, hasChildren: false }], nextCursor: null });
  expect(await call(writer, children, { document_id: branch.id })).toEqual({ items: [], nextCursor: null });
  const all = await call<Batch>(writer, search, { query: '验收' });
  expect(all.items.map(p => p.documentId).sort()).toEqual([atlas.id, branch.id, open.id, child.id].sort());
  const scoped = await call<Batch>(writer, search, { root_id: atlas.id, query: '验收' });
  expect(scoped.items.map(p => p.documentId).sort()).toEqual([atlas.id, branch.id].sort());
  const visible = await call(writer, read, { document_id: open.id });
  expect(visible).toMatchObject({ body: open.markdown });
  const exposed = JSON.stringify([first, second, direct, all, scoped, visible]);
  for (const page of [top, detail, hidden, boreal]) {
    expect(exposed).not.toContain(page.id);
    expect(exposed).not.toContain(page.title);
    expect(await call(writer, read, { document_id: page.id })).toEqual(unavailable);
    expect(await call(writer, search, { query: page.title })).toEqual({ items: [], nextCursor: null });
  }
  expect(await call(writer, read, { document_id: detail.id, cursor: chunk.nextCursor })).toEqual(unavailable);
  expect(await call(writer, roots, { cursor: branch.id })).toEqual(unavailable);
  expect(await call(writer, children, { document_id: atlas.id, cursor: open.id })).toEqual(unavailable);
  expect(await call(writer, search, { query: '验收', cursor: detail.id })).toEqual(unavailable);
  expect(await call(writer, search, { query: '验收', root_id: atlas.id, cursor: open.id })).toEqual(unavailable);
  await change(detail.id, writer, 'inherit');
  expect(await call(writer, roots)).toMatchObject({ items: [{ documentId: atlas.id }] });
  expect(await call(writer, children, { document_id: atlas.id })).toMatchObject({ items: [{ hasChildren: true }] });
});

test('the nearest setting governs new and existing children within each connection’s action ceiling', async () => {
  const { call, writer, issue, atlas, branch, detail, boreal, change, permissions } = await fixture();
  const reader = await issue('B', 'read');
  const creator = await issue('C', 'create');
  for (const agent of [reader, creator]) await change(boreal.id, agent, 'write');
  const grants = await permissions(boreal.id);
  for (const agent of [reader, creator]) {
    expect(grants.items.find(item => item.agentId === agent.connection.id)).toMatchObject({
      setting: 'write', effective: agent.connection.access,
    });
    const result = await call<Batch>(agent, roots);
    expect(result.items.find(p => p.documentId === boreal.id)).toMatchObject({
      actions: agent === reader ? ['read'] : ['read', 'createChild'],
    });
  }
  expect(await call(creator, create, { request_id: 'created', parent_id: boreal.id, body: '收录' }))
    .toMatchObject({ state: 'accepted' });
  await change(branch.id, writer, 'read');
  const edit = { request_id: 'once', document_id: detail.id, base_revision: 1, changes: { title: '更新细节' } };
  expect(await call(writer, update, edit)).toEqual(forbidden);
  expect(await call(writer, create, { request_id: 'child', parent_id: branch.id, body: '不可新增' })).toEqual(forbidden);
  await change(detail.id, writer, 'write');
  await change(atlas.id, writer, 'none');
  expect(await call(writer, roots)).toMatchObject({ items: [{ documentId: branch.id, actions: ['read'] }] });
  expect(await call(writer, update, edit)).toMatchObject({ state: 'accepted', revision: 2 });
  await change(branch.id, writer, 'inherit');
  expect(await call(writer, read, { document_id: branch.id })).toEqual(unavailable);
  expect(await call(writer, roots)).toMatchObject({ items: [{ documentId: detail.id }] });
  await change(detail.id, writer, 'inherit');
  expect(await call(writer, roots)).toEqual({ items: [], nextCursor: null });
  expect(await call(reader, read, { document_id: detail.id })).toMatchObject({ title: '更新细节' });
});

test('MCP rechecks both write rights and visibility of a previously created child before replay', async () => {
  const { app, headers, rpc, call, writer, change, branch, detail, get } = await fixture();
  const input = { parent_id: branch.id, request_id: 'new', title: '交付物', body: '范围内' };
  const edit = { request_id: 'edit', document_id: detail.id, base_revision: 1, changes: { title: '修订' } };
  const created = await call<{ documentId: string }>(writer, create, input);
  const revised = await call(writer, update, edit);
  expect(revised).toMatchObject({ state: 'accepted', revision: 2 });
  await change(created.documentId, writer, 'none');
  expect(await call(writer, create, input)).toEqual(unavailable);
  await change(created.documentId, writer, 'inherit');
  await change(branch.id, writer, 'read');
  expect(await call(writer, create, input)).toEqual(forbidden);
  expect(await call(writer, update, edit)).toEqual(forbidden);
  await change(branch.id, writer, 'none');
  expect(await call(writer, create, input)).toEqual(unavailable);
  expect(await call(writer, update, edit)).toEqual(unavailable);
  await change(branch.id, writer, 'inherit');
  expect(await call(writer, create, input)).toEqual(created);
  expect(await call(writer, update, edit)).toEqual(revised);
  expect((await get(detail.id)).json().version).toBe(2);
  expect((await app.inject({
    url: '/api/v1/agents/' + writer.connection.id + '/revoke', method: 'POST', headers, payload: {},
  })).statusCode).toBe(200);
  expect((await rpc(writer, create, input)).statusCode).toBe(401);
  expect((await rpc(writer, update, edit)).statusCode).toBe(401);
});

test('permission updates check the preview and reuse the original result without overwriting later settings', async () => {
  const { get, post, edit, writer, atlas, branch, detail, permissions, permissionInput, change } = await fixture();
  const original = await permissionInput(branch.id, writer, 'read');
  await change(detail.id, writer, 'none');
  rejected(await post(branch.id, '/permissions', original), 409, 'stale_preview');
  expect((await permissions(branch.id)).items).toMatchObject([{
    setting: 'inherit', effective: 'write', inheritedFrom: { id: atlas.id },
    following: 0, exceptions: 1, exceptionRoots: [{ id: detail.id, title: detail.title }],
  }]);
  const input = await permissionInput(branch.id, writer, 'read');
  const first = await post(branch.id, '/permissions', input);
  expect(first.statusCode).toBe(200);
  expect(first.json()).toMatchObject({ documentId: branch.id, parentId: atlas.id, baseVersion: 1 });
  await change(branch.id, writer, 'none');
  const latest = await permissions(branch.id);
  expect((await post(branch.id, '/permissions', input)).json()).toEqual(first.json());
  expect(await permissions(branch.id)).toEqual(latest);
  rejected(await post(branch.id, '/permissions', { ...input, setting: 'write' }), 409, 'request_reused');
  rejected(await edit(branch.id, { requestId: input.requestId, baseVersion: 1, title: '碰撞' }), 409, 'request_reused');
  expect((await get(branch.id)).json()).toEqual(branch);
  const outdated = await permissionInput(branch.id, writer, 'inherit');
  const requestId = randomUUID();
  expect((await edit(branch.id, { requestId, baseVersion: 1, title: '更新清单' })).statusCode).toBe(200);
  rejected(await post(branch.id, '/permissions', outdated), 409, 'stale_preview');
  rejected(await post(branch.id, '/permissions', { ...outdated, requestId }), 409, 'request_reused');
});

test('moving a subtree requires explicit expansion approval and preserves exceptions, history and stable IDs', async () => {
  const { add, get, post, edit, call, writer, top, boreal, atlas, change, preview, permissions } = await fixture();
  const report = await add('交付记录', boreal.id);
  const leaf = await add('版本说明', report.id);
  const privatePage = await add('内部报价', boreal.id);
  await change(privatePage.id, writer, 'none');
  expect((await edit(boreal.id, { requestId: 'edit', baseVersion: 1, title: 'Boreal 2' })).statusCode).toBe(200);
  const before = await permissions(boreal.id);
  const original = (await get(boreal.id)).json<LibraryPage>();
  const plan = await preview(boreal.id, atlas.id);
  expect(plan).toMatchObject({
    from: { id: top.id }, to: { id: atlas.id }, document: { id: boreal.id, title: original.title },
    subtreeSize: 4, expands: true, baseVersion: 2,
  });
  for (const page of [boreal, report, leaf]) {
    expect(plan.changes.find(item => item.document.id === page.id)).toMatchObject({
      agentId: writer.connection.id, before: 'none', after: 'write', setting: 'inherit',
    });
  }
  expect(plan.changes.find(item => item.document.id === privatePage.id)).toMatchObject({
    agentId: writer.connection.id, before: 'none', after: 'none', setting: 'none',
  });
  // Closing a preview sends no commit. Even a submitted move without confirmation must have no effect.
  expect(await permissions(boreal.id)).toEqual(before);
  expect((await get(boreal.id)).json()).toEqual(original);
  rejected(await post(boreal.id, '/move', moveInput(plan)), 400, 'invalid');
  expect(await call(writer, read, { document_id: leaf.id })).toEqual(unavailable);
  const accepted = moveInput(plan, true);
  const result = await post(boreal.id, '/move', accepted);
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({ documentId: boreal.id, parentId: atlas.id, baseVersion: 2 });
  expect((await get(boreal.id)).json()).toEqual({ ...original, parentId: atlas.id });
  expect((await get(boreal.id, '/revisions/1')).json()).toMatchObject({
    id: boreal.id, title: boreal.title, markdown: boreal.markdown, currentVersion: 2,
  });
  expect(await call(writer, read, { document_id: leaf.id })).toMatchObject({ documentId: leaf.id, body: leaf.markdown });
  expect(await call(writer, read, { document_id: privatePage.id })).toEqual(unavailable);
  expect((await permissions(privatePage.id)).items).toMatchObject([{ setting: 'none', effective: 'none' }]);
  const restored = await post(boreal.id, '/restore', { requestId: 'restore', baseVersion: 2, sourceVersion: 1 });
  expect(restored.statusCode).toBe(200);
  expect(restored.json()).toMatchObject({ id: boreal.id, parentId: atlas.id, title: boreal.title, version: 3 });
  expect(await call(writer, read, { document_id: boreal.id })).toMatchObject({ revision: 3 });
  expect(await call(writer, read, { document_id: privatePage.id })).toEqual(unavailable);

  const detach = await preview(boreal.id, null);
  expect(detach).toMatchObject({ from: { id: atlas.id }, to: null, expands: false });
  expect(detach.changes.find(item => item.document.id === leaf.id)).toMatchObject({ before: 'write', after: 'none' });
  expect((await post(boreal.id, '/move', moveInput(detach))).statusCode).toBe(200);
  expect(await call(writer, read, { document_id: leaf.id })).toEqual(unavailable);
  expect((await post(boreal.id, '/move', accepted)).json()).toEqual(result.json());
  rejected(await post(boreal.id, '/move', { ...accepted, parentId: null }), 409, 'request_reused');
  expect((await get(boreal.id)).json()).toMatchObject({ parentId: null, version: 3 });
  expect((await get(report.id)).json().parentId).toBe(boreal.id);
  expect((await get(boreal.id, '/revisions')).json().items).toHaveLength(3);
});

test('move previews distinguish current document files from independently authorized linked and cited sources', async () => {
  const { storage, writer, boreal, atlas, add, change } = await fixture();
  const owner = storage.auth.owner()!.id;
  const docs = new Documents(storage.documents);
  const agents = new Agents(storage.agents);
  const actor = agents.authenticate(writer.apiKey);
  const reviewer = agents.create(owner, { name: 'A', access: 'suggest', rootId: atlas.id });
  const review = agents.authenticate(reviewer.apiKey);
  const leaf = await add('记录', boreal.id);
  const hidden = await add('例外', boreal.id);
  await change(hidden.id, writer, 'none');
  const upload = (name: string) => docs.attachments.upload(owner, {
    id: randomUUID(), name, size: 1, offset: 0,
  }, Buffer.from('a')).id;
  const source = docs.sources.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, title: '依据', text: '仅限核对', uploadIds: [upload('source.txt')],
    documentId: leaf.id, documentVersion: 1,
  });
  const citation = { sourceId: source.id, snapshot: 1, locator: 'p.1', quote: '仅限核对' };
  docs.write(owner, boreal.id, { requestId: 'cite', baseVersion: 1, citation });
  const child = docs.write(owner, leaf.id, {
    requestId: 'both', baseVersion: 1, citation, uploadIds: [upload('notes.txt')],
  });
  const exception = docs.write(owner, hidden.id, { requestId: 'hidden', baseVersion: 1, uploadIds: [upload('hidden.txt')] });
  const preview = () => docs.tree.preview(owner, boreal.id, { parentId: atlas.id });
  const move = (plan: MovePreview) => docs.tree.apply(owner, boreal.id, 'move', moveInput(plan, true));
  expect(() => docs.tree.preview(actor, boreal.id, { parentId: atlas.id })).toThrow('forbidden');
  const initial = preview();
  expect(initial).toMatchObject({ attachments: 2, sources: 1, expands: true });
  const row = (plan: MovePreview, id: string, agentId = writer.connection.id) =>
    plan.changes.find(item => item.agentId === agentId && item.document.id === id);
  expect(row(initial, boreal.id)).toMatchObject({
    attachments: [], sources: [{ id: source.id, linked: false, cited: true, access: 'none' }],
  });
  expect(row(initial, leaf.id)).toMatchObject({
    attachments: [{ name: 'notes.txt' }], sources: [{ id: source.id, title: '依据', linked: true, cited: true, access: 'none' }],
  });
  expect(row(initial, hidden.id)).toMatchObject({ before: 'none', after: 'none', attachments: [{ name: 'hidden.txt' }] });
  expect(row(initial, hidden.id, reviewer.connection.id)).toMatchObject({ before: 'none', after: 'read', suggestOnly: true });
  expect(JSON.stringify(initial)).not.toMatch(/仅限核对|source\.txt|sha256/);

  const { baseVersion, sourceVersion } = docs.sources.linked(owner, leaf.id);
  docs.sources.associate(owner, leaf.id, { requestId: 'detach', baseVersion, sourceVersion, sourceId: source.id, linked: false });
  expect(() => move(initial)).toThrow('stale_preview');
  const detached = preview();
  expect(row(detached, leaf.id)?.sources).toMatchObject([{ linked: false, cited: true }]);
  docs.sources.grant(owner, source.id, {
    requestId: 'grant', baseVersion: 1, sourceVersion: docs.sources.permissions(owner, source.id).sourceVersion,
    agentId: reviewer.connection.id, access: 'read',
  });
  expect(() => move(detached)).toThrow('stale_preview');
  const granted = preview();
  expect(row(granted, leaf.id, reviewer.connection.id)?.sources).toMatchObject([{ access: 'read' }]);
  docs.sources.write(owner, source.id, { requestId: 'append', baseVersion: 1, title: '依据', text: '更新' });
  expect(() => move(granted)).toThrow('stale_preview');
  const updated = preview();
  docs.write(owner, leaf.id, { requestId: 'new-file', baseVersion: 2, uploadIds: [upload('later.txt')] });
  expect(() => move(updated)).toThrow('stale_preview');
  expect(() => docs.attachments.file(actor, child.attachments![0]!.id)).toThrow('missing');
  const final = preview();
  expect(final.attachments).toBe(3);
  docs.sources.write(owner, null, { requestId: 'unrelated', baseVersion: 0, title: '其他项目', text: '独立记录' });
  const grants = docs.sources.permissions(owner, source.id);
  move(final);
  expect(docs.attachments.file(actor, child.attachments![0]!.id).name).toBe('notes.txt');
  expect(() => docs.attachments.file(actor, exception.attachments![0]!.id)).toThrow('missing');
  expect(docs.read(actor, leaf.id).citations).toBeUndefined();
  expect(() => docs.sources.read(actor, source.id)).toThrow('missing');
  expect(docs.read(review, leaf.id).citations).toEqual([citation]);
  expect(docs.sources.permissions(owner, source.id)).toEqual(grants);
});

test.each(['link', 'grant'])('move confirmation checks every related source %s even if the visible totals stay the same', async kind => {
  const { storage, writer, top, boreal, atlas, add, change } = await fixture();
  const owner = storage.auth.owner()!.id;
  const docs = new Documents(storage.documents);
  const { connection } = new Agents(storage.agents).create(owner, { name: 'Same access', rootId: top.id });
  const hidden = await add('Private branch', boreal.id);
  const leaf = await add('Inherited exception', hidden.id);
  await change(hidden.id, writer, 'none');
  const source = docs.sources.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, title: 'Report', text: 'Evidence', documentId: boreal.id, documentVersion: 1,
  });
  function link(linked: boolean) {
    const { baseVersion, sourceVersion } = docs.sources.linked(owner, leaf.id);
    docs.sources.associate(owner, leaf.id, { requestId: randomUUID(), sourceId: source.id, baseVersion, sourceVersion, linked });
  }
  link(true);
  const preview = () => docs.tree.preview(owner, boreal.id, { parentId: atlas.id });
  const before = preview();
  expect(before.expands).toBe(true);
  expect(before.sources).toBe(1);
  expect(before.changes.some(item => item.document.id === leaf.id || item.agentId === connection.id)).toBe(false);
  if (kind === 'link') link(false);
  else docs.sources.grant(owner, source.id, {
    requestId: randomUUID(), baseVersion: 1, sourceVersion: docs.sources.permissions(owner, source.id).sourceVersion,
    agentId: connection.id, access: 'none',
  });
  expect(preview().sources).toBe(1);
  expect(() => docs.tree.apply(owner, boreal.id, 'move', moveInput(before, true))).toThrow('stale_preview');
  expect(docs.read(owner, boreal.id).parentId).toBe(top.id);
});

test('editing a descendant without renaming it invalidates an earlier permission expansion preview', async () => {
  const { add, post, edit, writer, atlas, boreal, preview, call } = await fixture();
  const leaf = await add('测试记录', boreal.id);
  const initial = await preview(boreal.id, atlas.id);
  expect(initial.expands).toBe(true);
  expect((await edit(leaf.id, { requestId: randomUUID(), baseVersion: 1, markdown: '修订后的私人记录' })).statusCode).toBe(200);
  rejected(await post(boreal.id, '/move', moveInput(initial, true)), 409, 'stale_preview');
  expect(await call(writer, read, { document_id: leaf.id })).toEqual(unavailable);
  const revised = await preview(boreal.id, atlas.id);
  expect(revised.previewToken).not.toBe(initial.previewToken);
  expect((await post(boreal.id, '/move', moveInput(revised, true))).statusCode).toBe(200);
  expect(await call(writer, read, { document_id: leaf.id })).toMatchObject({ body: '修订后的私人记录' });
});

test('moving from read to write needs consent and previews expire after new children, rule changes or edits', async () => {
  const { add, post, edit, get, writer, top, atlas, boreal, branch, preview, change } = await fixture();
  await change(top.id, writer, 'read');
  const first = await preview(boreal.id, atlas.id);
  expect(first.expands).toBe(true);
  expect(first.changes).toMatchObject([{ document: { id: boreal.id }, before: 'read', after: 'write' }]);
  rejected(await post(boreal.id, '/move', moveInput(first)), 400, 'invalid');
  rejected(await post(boreal.id, '/move', { ...moveInput(first, true), parentId: branch.id }), 409, 'stale_preview');
  const child = await add('预览后新增', boreal.id);
  rejected(await post(boreal.id, '/move', moveInput(first, true)), 409, 'stale_preview');
  const second = await preview(boreal.id, atlas.id);
  expect(second.changes.some(item => item.document.id === child.id)).toBe(true);
  await change(atlas.id, writer, 'read');
  rejected(await post(boreal.id, '/move', moveInput(second, true)), 409, 'stale_preview');
  const third = await preview(boreal.id, atlas.id);
  expect(third.expands).toBe(false);
  expect((await edit(boreal.id, { requestId: 'rename', baseVersion: 1, title: '新标题' })).statusCode).toBe(200);
  rejected(await post(boreal.id, '/move', moveInput(third)), 409, 'stale_preview');
  expect((await get(boreal.id)).json().parentId).toBe(top.id);
  const current = await preview(boreal.id, atlas.id);
  expect((await post(boreal.id, '/move', moveInput(current))).statusCode).toBe(200);
  expect((await get(boreal.id)).json()).toMatchObject({ parentId: atlas.id, version: 2, title: '新标题' });
});

test('tree management requires the owner, rejects cycles and conceals other libraries and connections', async () => {
  const { storage, dir, writer, get, post, preview, permissionInput, call, atlas, boreal, detail } = await fixture();
  const db = new Database(join(dir, 'prism.db'));
  try {
    db.exec("INSERT INTO users(id,username,credential) VALUES('other','other','disabled')");
  } finally {
    db.close();
  }
  const foreign = new Documents(storage.documents).write('other', null, {
    title: '其他知识库', requestId: randomUUID(), baseVersion: 0,
  });
  const agent = new Agents(storage.agents).create('other', { name: '外部连接', rootId: foreign.id });
  const rule = await permissionInput(boreal.id, writer, 'read');
  const move = moveInput(await preview(boreal.id, atlas.id), true);
  const noOwner = { cookie: '', authorization: 'Bearer ' + writer.apiKey };
  expect((await get(boreal.id, '/permissions', noOwner)).statusCode).toBe(401);
  for (const [path, input] of [
    ['/permissions', rule], ['/move/preview', { parentId: atlas.id }], ['/move', move],
  ] as const) {
    expect((await post(boreal.id, path, input, noOwner)).statusCode).toBe(401);
    expect((await post(boreal.id, path, input, { origin: 'https://example.invalid' })).statusCode).toBe(403);
    rejected(await post(boreal.id, path, { ...input, ownerId: 'other' }), 400, 'invalid');
  }
  rejected(await post(boreal.id, '/permissions', { ...rule, setting: 'admin' }), 400, 'invalid');
  rejected(await post(boreal.id, '/move', { ...move, acceptExpansion: 'true' }), 400, 'invalid');
  rejected(await post(boreal.id, '/move/preview', {}), 400, 'invalid');
  const missing = await get(randomUUID(), '/permissions');
  rejected(missing, 404, 'missing');
  for (const response of [
    await get(foreign.id, '/permissions'), await post(foreign.id, '/permissions', rule),
    await post(boreal.id, '/permissions', { ...rule, agentId: agent.connection.id }),
    await post(foreign.id, '/move/preview', { parentId: atlas.id }),
    await post(boreal.id, '/move/preview', { parentId: foreign.id }),
    await post(boreal.id, '/move', { ...move, parentId: foreign.id }),
  ]) expect([response.statusCode, response.body]).toEqual([404, missing.body]);
  for (const parentId of [atlas.id, detail.id]) {
    rejected(await post(atlas.id, '/move/preview', { parentId }), 400, 'invalid');
    rejected(await post(atlas.id, '/move', { ...move, parentId }), 400, 'invalid');
  }
  expect(await call(writer, read, { document_id: foreign.id })).toEqual(unavailable);
  expect((await get(boreal.id)).json()).toEqual(boreal);
});

test('a failed request log rolls back permissions and moves before competing retries', async () => {
  const { dir, writer, atlas, boreal, get, post, preview, permissions, permissionInput, call } = await fixture();
  const before = await permissions(boreal.id);
  const rule = await permissionInput(boreal.id, writer, 'none');
  const move = moveInput(await preview(boreal.id, atlas.id), true);
  const setRule = () => post(boreal.id, '/permissions', rule);
  const relocate = () => post(boreal.id, '/move', move);
  const db = new Database(join(dir, 'prism.db'));
  try {
    db.exec("CREATE TRIGGER fail_tree BEFORE INSERT ON tree_requests BEGIN SELECT RAISE(ABORT, 'private error'); END");
    for (const attempt of [setRule, relocate]) {
      const result = await attempt();
      rejected(result, 503, 'unavailable');
      expect(result.body).not.toContain('private error');
      expect((await get(boreal.id)).json()).toEqual(boreal);
      expect(await permissions(boreal.id)).toEqual(before);
    }
    db.exec('DROP TRIGGER fail_tree');
  } finally {
    db.close();
  }
  const results = await Promise.all([setRule(), relocate()]);
  expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
  rejected(results.find(result => result.statusCode === 409)!, 409, 'stale_preview');
  const moved = results[1].statusCode === 200;
  expect((await get(boreal.id)).json().parentId).toBe(moved ? atlas.id : boreal.parentId);
  expect((await permissions(boreal.id)).items[0]?.setting).toBe(moved ? 'inherit' : 'none');
  expect(await call(writer, read, { document_id: boreal.id })).toMatchObject(moved ? { title: boreal.title } : unavailable);
});
