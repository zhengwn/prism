import { createHash, randomUUID } from 'node:crypto';
import { mkdtempDisposableSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { Agents, Documents, markdownExport, OwnerAuth } from '../../packages/core/src/index.js';
import { openMemoryStorage, openStorage } from '../../packages/database/src/index.js';
import type { AgentScope, IssuedKey } from '../../packages/contracts/src/index.js';

const endpoint = '/api/v1/agents';
const host = '127.0.0.1:8787';
const read = 'prism_read_document';
const create = 'prism_create_document';
const update = 'prism_update_document';
const search = 'prism_search_documents';

async function fixture(vite = false) {
  const storage = openMemoryStorage();
  const app = buildApp({ storage, localMcp: true, vite });
  onTestFinished(() => app.close());
  const docs = new Documents(storage.documents);
  const agents = new Agents(storage.agents);
  const webAuth = new OwnerAuth(storage.auth);
  const login = await webAuth.authenticate('setup', {
    code: webAuth.issueCode('setup'), username: 'owner', password: randomUUID(),
  });
  if (typeof login === 'string') throw new Error('Fixture setup failed');
  const owner = storage.auth.owner()!.id;
  const headers = { host, cookie: 'prism_agent_test_session=' + login.token, origin: 'http://' + host, 'x-prism-request': 'web' };
  const post = (path: string, payload: object = {}, extra = {}) =>
    app.inject({ method: 'POST', url: endpoint + path, headers: { ...headers, ...extra }, payload });
  const add = (title: string, parentId?: string) => docs.write(owner, null, {
    title, parentId, requestId: randomUUID(), baseVersion: 0, markdown: '验收 ' + title,
  });
  const hidden = add('保密父页');
  const root = add('Atlas', hidden.id);
  const sibling = add('保密同级', hidden.id);
  const child = add('测试报告', root.id);
  const issue = (access: string, name = 'A') => agents.create(owner, { name, rootId: root.id, access });
  const rpc = (token: string, method: string, params: object = {}, extra = {}, remoteAddress = '127.0.0.1') =>
    app.inject({ method: 'POST', url: '/mcp', remoteAddress,
      headers: { host, accept: 'application/json, text/event-stream', authorization: 'Bearer ' + token, ...extra },
      payload: { jsonrpc: '2.0', id: 1, method, params } });
  async function exchange(token: string, method: string, params: object = {}) {
    const response = await rpc(token, method, params);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.body.includes(token)).toBe(false);
    return JSON.parse(response.body.match(/^data: (.+)$/m)?.[1] ?? response.body);
  }
  const call = async (key: string, name: string, args: object = {}) => {
    const reply = await exchange(key, 'tools/call', { name, arguments: args });
    expect(reply.error).toBeUndefined();
    return reply.result.structuredContent;
  };
  const tools = async (key: string) => (await exchange(key, 'tools/list')).result.tools.map((t: {name: string}) => t.name);
  return { app, docs, agents, storage, owner, hidden, root, sibling, child, headers, post, issue, rpc, exchange, call, tools };
}

test('explicit Vite development uses the Web port for reading while the MCP endpoint stays on the API port', async () => {
  const { issue, root, app, headers, call } = await fixture(true);
  const { apiKey } = issue('write');
  const web = 'http://127.0.0.1:5173';
  expect((await app.inject({ url: endpoint, headers })).json().endpoint).toBe('http://' + host + '/mcp');
  const pin = await call(apiKey, read, { document_id: root.id });
  expect(pin.url).toBe(web + '/' + pin.referencePath);
  const report = await call(apiKey, create, { parent_id: root.id, request_id: randomUUID(), body: '[pin](' + pin.url + ')' });
  expect(report.url).toBe(web + '/' + report.referencePath);
  const refs = await app.inject({ url: '/api/v1/documents/' + report.documentId + '/references', headers });
  expect(refs.json()).toMatchObject({ readingOrigin: web, links: [{ documentId: root.id, version: 1 }] });
  const history = await app.inject({ url: '/api/v1/documents/' + root.id + '/revisions/1', headers });
  expect(history.json().readingOrigin).toBe(web);
});

test('MCP inferred titles normalize controls while preserving the original Markdown and explicit titles', async () => {
  const { call, issue, root } = await fixture();
  const { apiKey } = issue('create');
  const body = 'Method\t\tDescription\r\nSteps\tTest';
  const input = { parent_id: root.id, request_id: randomUUID(), body };
  const created = await call(apiKey, create, input);
  expect(created.state).toBe('accepted');
  expect(await call(apiKey, create, input)).toEqual(created);
  expect(await call(apiKey, read, { document_id: created.documentId })).toMatchObject({ title: 'Method Description', body });
  expect(await call(apiKey, create, { ...input, request_id: randomUUID(), title: 'Invalid\ttitle' }))
    .toEqual({ code: 'invalid_input' });
});

test('only independently granted snapshot links survive dynamic reads, paragraph edits and suggestion review', async () => {
  const { call, issue, root, owner, docs } = await fixture();
  const writer = issue('write');
  const reviewer = issue('suggest');
  const source = docs.sources.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, title: 'Evidence', text: 'First', documentId: root.id, documentVersion: 1,
  });
  const late = issue('write');
  const { snapshotUrl } = await call(writer.apiKey, 'prism_read_source', { source_id: source.id });
  const path = '#source/' + source.id + '/snapshots/1';
  const original = 'See [note](' + path + ') and [proof](' + snapshotUrl + ').';
  const { documentId: document_id } = await call(writer.apiKey, create, {
    request_id: randomUUID(), parent_id: root.id, title: 'Report', body: original,
  });
  const anchor = async (key: string) =>
    (await call(key, 'prism_list_references', { document_id, kind: 'anchors' })).items[0].anchorId;
  const replace = (key: string, anchor_id: string) => call(key, update, {
    request_id: randomUUID(), document_id, base_revision: 1,
    changes: { body: { op: 'replace_paragraph', anchor_id, text: 'Verified. ' + original } },
  });
  expect((await call(writer.apiKey, read, { document_id })).body).toBe(original);
  const masked = await call(late.apiKey, read, { document_id });
  expect(masked.body).toBe(original.replaceAll(path, '#unavailable'));
  expect(await replace(late.apiKey, await anchor(late.apiKey))).toEqual({ code: 'unavailable' });
  expect(await replace(writer.apiKey, await anchor(writer.apiKey))).toMatchObject({ revision: 2 });
  const proposal = await call(reviewer.apiKey, 'prism_suggest_document', {
    request_id: randomUUID(), document_id, base_revision: 2,
    proposal: { kind: 'paragraph', anchor_id: await anchor(reviewer.apiKey), body: 'Recheck. ' + original },
  });
  expect(proposal.state).toBe('pending');
  expect(docs.reviews.list(owner).items[0]?.canAccept).toBe(true);
  const { sourceVersion, baseVersion } = docs.sources.permissions(owner, source.id);
  docs.sources.grant(owner, source.id, { requestId: randomUUID(), agentId: reviewer.connection.id,
    sourceVersion, baseVersion, access: 'none' });
  expect(docs.reviews.list(owner).items[0]?.canAccept).toBe(false);
  expect(() => docs.reviews.decide(owner, proposal.submissionId, {
    requestId: randomUUID(), baseVersion: 2, decision: 'accept',
  })).toThrow('conflict');
  expect((await call(reviewer.apiKey, read, { document_id })).body).not.toContain(source.id);
  expect((await call(writer.apiKey, read, { document_id })).body).toBe('Verified. ' + original);
});

test('document and source continuations bind the visible metadata as well as the text', async () => {
  const { call, issue, owner, docs, root, child } = await fixture();
  const { apiKey, connection } = issue('read');
  const entry = docs.sources.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, title: 'Evidence', text: '🧪Original', documentId: root.id, documentVersion: 1,
  });
  const citation = { sourceId: entry.id, snapshot: 1, locator: 'p1' };
  docs.write(owner, child.id, { requestId: randomUUID(), baseVersion: 1, citation });
  const sourceArgs = { source_id: entry.id, snapshot: 1, max_chars: 1 };
  const docArgs = { document_id: child.id, revision: 2, max_chars: 1 };
  const first = await call(apiKey, read, docArgs);
  const original = await call(apiKey, 'prism_read_source', sourceArgs);
  expect(first.citations).toEqual([citation]);
  expect(original.documents).toMatchObject([{ id: root.id }]);
  const sourceNext = { ...sourceArgs, cursor: original.nextCursor };
  expect((await call(apiKey, 'prism_read_source', sourceNext)).text).toBe('O');
  docs.write(owner, root.id, { requestId: randomUUID(), baseVersion: 1, title: 'Renamed' });
  expect(await call(apiKey, 'prism_read_source', sourceNext)).toEqual({ code: 'cursor_changed' });
  const docNext = { ...docArgs, cursor: first.nextCursor };
  expect((await call(apiKey, read, docNext)).citations).toEqual([citation]);
  const { baseVersion, sourceVersion } = docs.sources.permissions(owner, entry.id);
  docs.sources.grant(owner, entry.id, { requestId: randomUUID(), baseVersion, sourceVersion, agentId: connection.id, access: 'none' });
  expect(await call(apiKey, read, docNext)).toEqual({ code: 'cursor_changed' });
  expect(await call(apiKey, 'prism_read_source', sourceNext)).toEqual({ code: 'unavailable' });
  const masked = await call(apiKey, read, docArgs);
  expect(masked).not.toHaveProperty('citations');
  docs.reviews.confirm(owner, child.id, { requestId: randomUUID(), baseVersion: 2 });
  expect(await call(apiKey, read, { ...docArgs, cursor: masked.nextCursor })).toEqual({ code: 'cursor_changed' });
  expect((await call(apiKey, read, docArgs)).confirmed).toBe(true);
});

test('a removed change-page boundary returns cursor_changed instead of silently truncating the list', async () => {
  const { app, headers, docs, root, issue, agents, owner } = await fixture();
  const { apiKey, connection } = issue('create');
  for (const title of ['First', 'Second', 'Third']) {
    docs.write(agents.authenticate(apiKey), null, { requestId: randomUUID(), parentId: root.id, baseVersion: 0, title });
  }
  const url = '/api/v1/changes?limit=1&authorId=' + connection.id;
  const first = (await app.inject({ url, headers })).json();
  const next = () => app.inject({ url: url + '&after=' + first.next, headers });
  expect((await next()).json().items).toHaveLength(1);
  const id = first.items[0].documentId;
  const { operation, baseVersion, treeVersion, sourceVersion, previewToken } = docs.trash.preview(owner, id, 'trash');
  docs.trash.apply(owner, id, { requestId: randomUUID(), operation, baseVersion, treeVersion, sourceVersion, previewToken });
  const stale = await next();
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toEqual({ error: 'cursor_changed' });
  const fresh = (await app.inject({ url, headers })).json();
  expect(fresh.items[0].documentId).not.toBe(id);
  expect(fresh.next).toBeTruthy();
});

test('architecture documents the actual MCP tools and registered HTTP routes', async () => {
  const architecture = readFileSync('docs/ARCHITECTURE.md', 'utf8');
  const { issue, tools } = await fixture();
  const documented = Array.from(architecture.matchAll(/^\| `(prism_\w+)` \|/gm), match => match[1]);
  const registered = new Set([...await tools(issue('write').apiKey), ...await tools(issue('suggest').apiKey)]);
  expect(documented.sort()).toEqual([...registered].sort());
  // The HTTPS gateway has the complete route set, including dynamic registration.
  const dir = mkdtempDisposableSync(join(tmpdir(), 'prism-routes-'));
  const app = buildApp({ storage: openStorage(dir.path), gatewayMcp: true,
    gateway: { origin: 'https://prism.test', matchesToken: () => false } });
  onTestFinished(async () => { await app.close(); dir.remove(); });
  // Fastify registers plugin routes while booting. Include disabled methods that deliberately return 405.
  const live = new Set<string>();
  app.addHook('onRoute', route => {
    for (const method of [route.method].flat()) {
      if (method !== 'HEAD') live.add(method + ' ' + route.url.replace(/\/$/, ''));
    }
  });
  await app.ready();
  const routes = [...architecture.matchAll(/^\| `(GET|POST|PATCH|DELETE) (\/[^ `]+)` \|/gm)];
  expect(routes.map(([, method, path]) => method + ' ' + path).sort()).toEqual([...live].sort());
  expect(app.hasRoute({ method: 'GET', url: '/health' })).toBe(true);
  expect(architecture).toContain('`GET /health`');
  for (const [, method, url] of routes) {
    if (!url || (method !== 'GET' && method !== 'POST' && method !== 'PATCH' && method !== 'DELETE')) {
      throw new Error('Invalid documented route');
    }
    expect(app.hasRoute({ method, url }), method + ' ' + url).toBe(true);
  }
});

test('only the owner can audit live entry points, exceptions and independent grants for a specific connection', async () => {
  const { app, headers, docs, owner, issue, agents, root, child, sibling } = await fixture();
  const writer = issue('write', 'Atlas');
  const other = issue('write', 'Atlas');
  const id = writer.connection.id;
  const scope = (agent = id, extra = {}) => app.inject({
    url: endpoint + '/' + agent + '/scope', headers: { ...headers, ...extra },
  });
  const create = { baseVersion: 0, requestId: randomUUID() };
  const add = (parentId: string, title: string) =>
    docs.write(owner, null, { ...create, requestId: randomUUID(), parentId, title });
  const reopened = add(child.id, 'Reopened');
  add(reopened.id, 'Inherits read');
  add(child.id, 'Hidden');
  add(root.id, 'Inherits write');
  const set = (doc: string, setting: 'read' | 'none' | 'inherit') => {
    const { baseVersion, treeVersion } = docs.tree.permissions(owner, doc);
    docs.tree.apply(owner, doc, 'permissions', { agentId: id, requestId: randomUUID(), baseVersion, treeVersion, setting });
  };
  set(child.id, 'none');
  set(reopened.id, 'read');
  set(sibling.id, 'read');
  const material = docs.sources.write(owner, null, {
    ...create, title: 'Evidence', text: 'Do not include in overview', documentId: sibling.id, documentVersion: 1,
  });
  const template = docs.templates.write(owner, null, {
    ...create, requestId: randomUUID(), name: 'Steps', markdown: 'Do not include in overview', agentIds: [id],
  });
  const rule = { name: 'Verify', description: 'Verification', body: 'Do not include in overview' };
  const released = docs.skills.write(owner, null, { ...rule, ...create, requestId: randomUUID(), action: 'publish', agentIds: [id] });
  docs.skills.write(owner, released.id, { ...rule, name: 'Unpublished', baseVersion: 1, requestId: randomUUID(), action: 'draft' });
  expect((await scope(id, { cookie: '', authorization: 'Bearer ' + writer.apiKey })).statusCode).toBe(401);
  expect(() => docs.tree.agentScope(agents.authenticate(writer.apiKey), id)).toThrow('forbidden');
  expect((await scope('missing')).statusCode).toBe(404);
  const response = await scope();
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toContain('no-store');
  expect(response.body).not.toContain(writer.apiKey);
  expect(response.body).not.toContain('Do not include');
  const view = response.json<AgentScope>();
  expect(view.visibleDocuments).toBe(5);
  expect(view.documents).toHaveLength(4);
  expect(view.documents).toEqual(expect.arrayContaining([
    { id: root.id, title: root.title, entry: true, access: 'write', following: 1 },
    { id: child.id, title: child.title, entry: false, access: 'none', following: 1 },
    { id: reopened.id, title: reopened.title, entry: true, access: 'read', following: 1 },
    { id: sibling.id, title: sibling.title, entry: true, access: 'read', following: 0 },
  ]));
  expect(view.sources).toEqual([{ id: material.id, title: 'Evidence', access: 'read' }]);
  expect(view.templates).toEqual([{ id: template.id, name: 'Steps', version: 1 }]);
  expect(view.skills).toEqual([{ id: released.id, name: 'Verify', release: 1 }]);
  expect((await scope(other.connection.id)).json()).toMatchObject({
    agentId: other.connection.id, visibleDocuments: 6, documents: [{ id: root.id, following: 5 }],
    sources: [], templates: [], skills: [],
  });
  set(sibling.id, 'inherit');
  const trash = docs.trash.preview(owner, root.id, 'trash');
  const { operation, baseVersion, treeVersion, sourceVersion, previewToken } = trash;
  docs.trash.apply(owner, root.id, { operation, baseVersion, treeVersion, sourceVersion, previewToken, requestId: randomUUID() });
  docs.skills.write(owner, released.id, { baseVersion: 2, requestId: randomUUID(), action: 'disable' });
  docs.templates.write(owner, template.id, {
    name: 'Steps', markdown: '', baseVersion: 1, requestId: randomUUID(), agentIds: [],
  });
  expect((await scope()).json()).toEqual({
    agentId: id, visibleDocuments: 0, documents: [], sources: view.sources, templates: [], skills: [],
  });
  agents.revoke(owner, id);
  expect((await scope()).statusCode).toBe(404);
  expect((await scope(other.connection.id)).statusCode).toBe(200);
});

test('only an authenticated owner can issue a scoped key and only that key opens MCP', async () => {
  const { app, post, root, headers, rpc, exchange, tools } = await fixture();
  const input = { name: 'Reader', rootId: root.id };
  expect((await post('', input, { cookie: '' })).statusCode).toBe(401);
  expect((await post('', input, { cookie: headers.cookie.replace('prism_agent_test_session', 'prism_test_session') })).statusCode).toBe(401);
  expect((await post('', input, { origin: 'http://localhost:9999' })).statusCode).toBe(403);
  for (const invalid of [{ ...input, access: 'owner' }, { ...input, ownerId: 'me' }, { name: 'x' }]) {
    expect((await post('', invalid)).statusCode).toBe(400);
  }
  expect((await post('', { ...input, rootId: 'missing' })).statusCode).toBe(404);
  const response = await post('', input);
  expect(response.statusCode).toBe(201);
  expect(response.headers['cache-control']).toBe('no-store');
  const { apiKey, connection } = response.json<IssuedKey>();
  expect(connection.access).toBe('read');
  const list = await app.inject({ url: endpoint, headers });
  expect(list.json().items).toEqual([connection]);
  expect(list.body.includes(apiKey)).toBe(false);
  expect((await rpc('', 'initialize', {}, { cookie: headers.cookie })).statusCode).toBe(401);
  expect((await rpc(apiKey, 'tools/list', {}, { origin: 'https://example.invalid' })).statusCode).toBe(403);
  expect((await rpc(apiKey, 'tools/list', {}, { host: 'example.invalid' })).statusCode).toBe(403);
  expect((await rpc(apiKey, 'tools/list', {}, {}, '192.0.2.2')).statusCode).toBe(403);
  expect((await app.inject({ url: endpoint, headers: { host, authorization: 'Bearer ' + apiKey } })).statusCode).toBe(401);
  expect((await app.inject({ url: '/mcp', headers: { host, authorization: 'Bearer ' + apiKey } })).statusCode).toBe(405);
  const init = await exchange(apiKey, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'pretend-owner', version: '1' },
  });
  expect(init.result.serverInfo.name).toBe('prism');
  for (const keyword of ['prism_list_skills', 'prism_get_skill', 'prism_search', 'prism_read_document', 'revision_conflict']) {
    expect(init.result.instructions).toContain(keyword);
  }
  expect(init.result.instructions).not.toContain(connection.id);
  expect(await tools(apiKey)).toEqual([
    'prism_list_roots', 'prism_list_children', search, read,
    'prism_list_references', 'prism_list_templates', 'prism_get_template',
    'prism_list_sources', 'prism_read_source', 'prism_read_attachment', 'prism_list_skills', 'prism_get_skill', 'prism_search',
  ]);
});

test('a nested grant hides parents, siblings, cursors and counts', async () => {
  const { docs, agents, root, hidden, sibling, child, post, issue, call, exchange } = await fixture();
  const { apiKey, connection } = issue('read');
  const session = agents.authenticate(apiKey);
  expect(docs.read(session, root.id).parentId).toBeNull();
  expect(await call(apiKey, 'prism_list_roots')).toEqual({
    items: [{ documentId: root.id, title: 'Atlas', revision: 1, actions: ['read'] }], nextCursor: null,
  });
  const children = await call(apiKey, 'prism_list_children', { document_id: root.id });
  expect(children.items.map((p: {documentId: string}) => p.documentId)).toEqual([child.id]);
  for (const document_id of [hidden.id, sibling.id, 'missing']) {
    expect(await call(apiKey, read, { document_id })).toEqual({ code: 'unavailable' });
    expect(await call(apiKey, search, { root_id: document_id, query: '验收' })).toEqual({ code: 'unavailable' });
    expect(await call(apiKey, 'prism_list_children', { document_id: root.id, cursor: document_id })).toEqual({ code: 'unavailable' });
  }
  expect((await call(apiKey, search, { query: '保密' })).items).toEqual([]);
  const page = await call(apiKey, search, { query: '验收', limit: 1 });
  expect(page.items[0].documentId).toBe(root.id);
  const next = await call(apiKey, search, { query: '验收', cursor: page.nextCursor });
  expect(next.items).toHaveLength(1);
  expect(next.items[0].documentId).toBe(child.id);
  expect(next.nextCursor).toBeNull();
  const denied = await exchange(apiKey, 'tools/call', { name: create, arguments: {
    parent_id: root.id, request_id: 'denied', body: 'not allowed',
  } });
  expect(denied.result?.isError || denied.error).toBeTruthy();
  expect(() => docs.write(session, null, { parentId: root.id, requestId: 'id', title: 'test', baseVersion: 0 })).toThrow('forbidden');
  expect(() => agents.revoke('different-owner', connection.id)).toThrow('missing');
  expect((await post('/' + connection.id + '/revoke')).statusCode).toBe(200);
  expect(() => docs.read(session, child.id)).toThrow('unauthorized');
});

test('a write grant cannot be enlarged by a request or by replaying another connection ID', async () => {
  const { root, issue, call, rpc, app, headers, owner, docs, agents } = await fixture();
  const a = issue('write');
  const b = issue('write', 'B');
  const payload = { parent_id: root.id, request_id: 'same', title: 'one', body: '私有内容' };
  const first = await call(a.apiKey, create, payload);
  const second = await call(b.apiKey, create, payload);
  expect(first.documentId).not.toBe(second.documentId);
  const nested = agents.create(owner, { name: 'Nested', rootId: first.documentId, access: 'write' });
  expect(await call(nested.apiKey, update, {
    document_id: second.documentId, base_revision: 1, request_id: 'bad', changes: { title: '越界' },
  })).toEqual({ code: 'unavailable' });
  expect(docs.read(owner, second.documentId).title).toBe('one');
  const session = agents.authenticate(nested.apiKey);
  expect(docs.read(session, first.documentId).parentId).toBeNull();
  expect((await rpc('not-a-key', 'tools/list', {}, { cookie: headers.cookie })).statusCode).toBe(401);
  expect((await app.inject({ url: '/mcp?token=not-accepted', headers: { host } })).statusCode).toBe(400);
  const listing = await app.inject({ url: endpoint, headers });
  expect(listing.body).not.toMatch(/key_digest|apiKey|keyDigest/);
});

test('search snippets include the entire match after Unicode context and stay compact for short queries', async () => {
  const { root, owner, docs, issue, call } = await fixture();
  const query = '验'.repeat(199) + '收';
  docs.write(owner, null, {
    requestId: randomUUID(), parentId: root.id, title: '长文', baseVersion: 0,
    markdown: '📝'.repeat(100) + query + '后文'.repeat(100),
  });
  const { apiKey } = issue('read');
  const long = await call(apiKey, search, { query });
  expect(long.items).toHaveLength(1);
  expect(long.items[0].snippet).toBe('📝'.repeat(50) + query);
  const short = await call(apiKey, search, { query: '后文' });
  expect(short.items[0].snippet).toBe(query.slice(-50) + '后文'.repeat(65));
});

test('a second agent independently finds the owner correction and keeps access after the writer is revoked', async () => {
  const { app, headers, root, issue, call, tools, post, rpc } = await fixture();
  const a = issue('create');
  const b = issue('read', 'B');
  const first = await call(a.apiKey, create, {
    request_id: 'review', parent_id: root.id, title: '安装复盘', body: '安装后无法启动。Windows 已验证。',
  });
  const markdown = '安装后无法启动。仅测试机 A 首次启动成功，Windows 未验证。';
  const edit = await app.inject({
    method: 'PATCH', url: '/api/v1/documents/' + first.documentId, headers,
    payload: { requestId: randomUUID(), baseVersion: first.revision, markdown },
  });
  expect(edit.statusCode).toBe(200);

  expect(await tools(b.apiKey)).toEqual([
    'prism_list_roots', 'prism_list_children', search, read,
    'prism_list_references', 'prism_list_templates', 'prism_get_template',
    'prism_list_sources', 'prism_read_source', 'prism_read_attachment', 'prism_list_skills', 'prism_get_skill', 'prism_search',
  ]);
  const roots = await call(b.apiKey, 'prism_list_roots');
  expect(roots.items).toMatchObject([{ title: 'Atlas', actions: ['read'] }]);
  const root_id = roots.items[0].documentId;
  expect((await call(b.apiKey, search, { root_id, query: 'Windows 已验证' })).items).toEqual([]);
  const found = await call(b.apiKey, search, { root_id, query: '安装后无法启动' });
  expect(found.items).toMatchObject([{ title: '安装复盘', revision: 2, snippet: markdown }]);

  expect((await post('/' + a.connection.id + '/revoke')).statusCode).toBe(200);
  expect((await rpc(a.apiKey, 'tools/list')).statusCode).toBe(401);
  const page = await call(b.apiKey, read, { document_id: found.items[0].documentId });
  expect(page).toMatchObject({ revision: 2, author: { type: 'owner' }, body: markdown });
});

test('one agent creates, another reads the human revision, stale edits are rejected', async () => {
  const { root, sibling, owner, call, issue, docs, agents, tools, exchange } = await fixture();
  const a = issue('create');
  const b = issue('read', 'B');
  const c = issue('write', 'C');
  expect(await tools(a.apiKey)).toContain(create);
  expect(await tools(a.apiKey)).not.toContain(update);
  const input = { request_id: 'shared', parent_id: root.id, body: 'Mac only', title: '验收记录' };
  expect(await call(a.apiKey, create, { ...input, parent_id: sibling.id })).toEqual({ code: 'unavailable' });
  const forged = await exchange(a.apiKey, 'tools/call', { name: create, arguments: { ...input, authorId: owner } });
  expect(forged.result?.isError || forged.error).toBeTruthy();
  const first = await call(a.apiKey, create, input);
  expect(first).toMatchObject({ state: 'accepted', revision: 1 });
  const document_id = first.documentId;
  expect(docs.read(owner, document_id)).toMatchObject({ agentName: 'A', authorId: a.connection.id });
  const editable = agents.authenticate(c.apiKey);
  expect(() => docs.write(editable, null, { requestId: 'no-root', title: 'X', baseVersion: 0 })).toThrow('forbidden');
  expect(() => docs.write(editable, document_id, { requestId: 'no-replace', markdown: 'X', baseVersion: 1 })).toThrow('forbidden');
  const chunk = await call(b.apiKey, read, { document_id, max_chars: 3 });
  expect(chunk.body).toBe('Mac');
  expect((await call(b.apiKey, read, { document_id, cursor: chunk.nextCursor })).body).toBe(' only');
  docs.write(owner, document_id, { requestId: 'shared', baseVersion: 1, markdown: '仅测试机 A' });
  expect(await call(a.apiKey, create, input)).toEqual(first);
  expect(await call(a.apiKey, create, { ...input, body: 'other' })).toEqual({ code: 'request_conflict' });
  expect((await call(b.apiKey, read, { document_id })).body).toBe('仅测试机 A');
  expect((await call(b.apiKey, read, { document_id, cursor: chunk.nextCursor })).code).toBe('revision_conflict');
  const change = { document_id, request_id: 'shared', base_revision: 1, changes: { body: { op: 'append', text: '\n补充' } } };
  expect(await call(c.apiKey, update, change)).toEqual({ code: 'revision_conflict', documentId: document_id, currentRevision: 2 });
  const current = { ...change, base_revision: 2 };
  expect((await call(c.apiKey, update, current)).revision).toBe(3);
  expect((await call(c.apiKey, update, current)).revision).toBe(3);
  expect(docs.read(owner, document_id)).toMatchObject({ version: 3, markdown: '仅测试机 A\n补充', agentName: 'C' });
});

test('rotation keeps identity and replay history, revocation stops a queued write and further calls', async () => {
  const { root, owner, post, call, rpc, issue, docs, agents } = await fixture();
  const a = issue('write');
  const body = { parent_id: root.id, request_id: 'single', title: 'Once', body: 'A' };
  const first = await call(a.apiKey, create, body);
  const path = '/' + a.connection.id;
  const rotated = (await post(path + '/rotate')).json<IssuedKey>();
  expect(rotated.connection.id).toBe(a.connection.id);
  expect((await rpc(a.apiKey, 'tools/list')).statusCode).toBe(401);
  expect(await call(rotated.apiKey, create, body)).toEqual(first);
  const pending = agents.authenticate(rotated.apiKey);
  expect((await post(path + '/revoke')).statusCode).toBe(200);
  expect((await post(path + '/rotate')).statusCode).toBe(404);
  expect((await rpc(rotated.apiKey, 'tools/call', { name: create, arguments: body })).statusCode).toBe(401);
  expect(() => docs.write(pending, null, { requestId: 'single', baseVersion: 0, parentId: root.id,
    title: 'Once', markdown: 'A' })).toThrow('unauthorized');
  expect(docs.read(owner, first.documentId).authorId).toBe(a.connection.id);
});

test('MCP pages linked summaries without fetching snapshot bodies and keeps the visible association version', async () => {
  const { owner, docs, storage, root, hidden, call, issue } = await fixture();
  const writer = issue('write');
  const actor = new Agents(storage.agents).authenticate(writer.apiKey);
  const expected = Array.from({ length: 5 }, (_, i) => {
    const receipt = docs.sources.write(actor, null, {
      requestId: randomUUID(), baseVersion: 0, title: 'Paper ' + i, author: 'Team', published: '2026',
      text: 'body'.repeat(2048) + i, documentId: root.id, documentVersion: 1,
    });
    const { id, version, title, url, published, author, collectorId, collectedAt, hasText, agentName } = docs.sources.read(actor, receipt.id);
    return { id, version, title, url, published, author, collectorId, collectedAt, hasText, agentName };
  }).sort((a, b) => a.id < b.id ? -1 : 1);
  const secret = docs.sources.write(owner, null, { requestId: randomUUID(), baseVersion: 0,
    title: 'Private', text: 'unshared', documentId: hidden.id, documentVersion: 1 });
  const { baseVersion, sourceVersion } = docs.sources.linked(owner, root.id);
  docs.sources.associate(owner, root.id, { baseVersion, sourceVersion, sourceId: secret.id, linked: true, requestId: randomUUID() });
  const version = parseInt(createHash('sha256').update(JSON.stringify([root.id, expected])).digest('hex').slice(0, 12), 16) + 1;
  const get = vi.spyOn(storage.documents.sources, 'get');
  const list = (cursor?: string) => call(writer.apiKey, 'prism_list_sources', { document_id: root.id, limit: 1, cursor });
  for (const [i, item] of expected.entries()) {
    expect(await list(expected[i - 1]?.id)).toEqual({
      baseVersion: 1, sourceVersion: version, items: [item], nextCursor: expected[i + 1] ? item.id : null,
    });
  }
  expect(get).not.toHaveBeenCalled();
  expect(docs.sources.linked(owner, root.id).items).toHaveLength(expected.length + 1);
  expect(get).not.toHaveBeenCalled();
  const first = expected[0]!;
  const permissions = docs.sources.permissions(owner, first.id);
  docs.sources.grant(owner, first.id, { requestId: randomUUID(), agentId: writer.connection.id,
    baseVersion: permissions.baseVersion, sourceVersion: permissions.sourceVersion, access: 'none' });
  expect(await list(first.id)).toEqual({ code: 'unavailable' });
  expect((await list()).sourceVersion).not.toBe(version);
});

test('MCP rechecks source, document and file grants on reads, attachment retries and citations', async () => {
  const { docs, owner, root, child, sibling, issue, call, tools, agents } = await fixture();
  const writer = issue('write');
  const maker = issue('create');
  const reader = issue('read');
  const other = agents.create(owner, { name: 'C', rootId: sibling.id, access: 'read' });
  expect(await tools(maker.apiKey)).toContain('prism_collect_source');
  expect(await tools(maker.apiKey)).not.toContain('prism_append_source');
  const chunk = { upload_id: randomUUID(), name: 'paper.pdf', size: 4, offset: 0, base64: 'cGFnZQ==' };
  expect(await call(maker.apiKey, 'prism_upload_attachment', chunk)).toMatchObject({ complete: true, offset: 4 });
  const input = { document_id: root.id, document_version: 1, request_id: randomUUID(), title: '论文',
    text: '🧪原文', url: 'https://example.invalid/paper', upload_ids: [chunk.upload_id] };
  expect(await call(writer.apiKey, 'prism_collect_source', input)).toEqual({ code: 'unavailable' });
  const first = await call(maker.apiKey, 'prism_collect_source', input);
  expect(first).toMatchObject({ version: 1, duplicate: false });
  const source_id = first.id;
  const page = await call(reader.apiKey, 'prism_read_source', { source_id, max_chars: 1 });
  expect(page.text).toBe('🧪');
  expect((await call(reader.apiKey, 'prism_read_source', { source_id, cursor: page.nextCursor })).text).toBe('原文');
  const attachment_id = page.attachments[0].id;
  expect(await call(reader.apiKey, 'prism_read_attachment', { attachment_id, offset: 1, length: 2 }))
    .toMatchObject({ base64: 'YWc=', nextOffset: 3 });
  expect(await call(other.apiKey, 'prism_read_attachment', { attachment_id, offset: 1 })).toEqual({ code: 'unavailable' });
  const state = await call(writer.apiKey, 'prism_list_sources', { document_id: child.id });
  const change = { document_id: child.id, base_revision: 1, source_id, linked: true, request_id: randomUUID(), source_version: state.sourceVersion };
  const link = await call(writer.apiKey, 'prism_link_source', change);
  expect(link.baseVersion).toBe(1);
  expect(await call(writer.apiKey, 'prism_link_source', change)).toEqual(link);
  expect(await call(writer.apiKey, 'prism_link_source', { ...change, request_id: randomUUID() })).toEqual({ code: 'stale_preview' });
  const citation = { sourceId: source_id, snapshot: 1, locator: 'p. 12', quote: '原文' };
  const request = { document_id: child.id, base_revision: 1, changes: { citation }, request_id: randomUUID() };
  expect((await call(writer.apiKey, update, request)).revision).toBe(2);
  expect((await call(reader.apiKey, read, { document_id: child.id })).citations).toEqual([citation]);
  const next = { source_id, base_version: 1, request_id: randomUUID(), text: '修订', title: '论文' };
  expect((await call(writer.apiKey, 'prism_append_source', next)).version).toBe(2);
  const latest = await call(writer.apiKey, 'prism_list_sources', { document_id: child.id });
  expect(latest.baseVersion).toBe(2);
  expect(latest.sourceVersion).not.toBe(link.sourceVersion);
  expect(await call(writer.apiKey, 'prism_link_source', change)).toEqual(link);
  expect(await call(writer.apiKey, 'prism_link_source', { ...change, linked: false })).toEqual({ code: 'request_conflict' });
  const unlink = { ...change, linked: false, request_id: randomUUID(), base_revision: 2, source_version: latest.sourceVersion };
  const unlinked = await call(writer.apiKey, 'prism_link_source', unlink);
  expect(unlinked).toEqual({ baseVersion: 2, sourceVersion: state.sourceVersion });
  expect(await call(writer.apiKey, 'prism_link_source', change)).toEqual(link);
  expect((await call(writer.apiKey, 'prism_list_sources', { document_id: child.id })).items).toEqual([]);
  const relink = { ...change, request_id: randomUUID(), base_revision: 2, source_version: unlinked.sourceVersion };
  expect(await call(writer.apiKey, 'prism_link_source', relink)).toEqual({ baseVersion: 2, sourceVersion: latest.sourceVersion });
  expect(await call(writer.apiKey, 'prism_link_source', unlink)).toEqual(unlinked);
  expect(await call(writer.apiKey, 'prism_list_sources', { document_id: child.id })).toEqual(latest);
  expect(await call(reader.apiKey, 'prism_read_source', { source_id, cursor: page.nextCursor })).toEqual({ code: 'cursor_changed' });
  expect((await call(reader.apiKey, 'prism_read_source', { source_id, snapshot: 1 })).text).toBe('🧪原文');
  for (const { connection, apiKey } of [writer, reader, maker]) {
    const { sourceVersion, baseVersion } = docs.sources.permissions(owner, source_id);
    docs.sources.grant(owner, source_id, { agentId: connection.id, sourceVersion, baseVersion, requestId: randomUUID(), access: 'none' });
    expect(await call(apiKey, 'prism_list_sources', { query: '论文' })).toEqual({ items: [], nextCursor: null });
    expect(await call(apiKey, 'prism_read_attachment', { attachment_id, offset: 3 })).toEqual({ code: 'unavailable' });
    expect(await call(apiKey, read, { document_id: child.id })).not.toHaveProperty('citations');
  }
  expect(await call(writer.apiKey, update, request)).toEqual({ code: 'unavailable' });
  expect(await call(writer.apiKey, 'prism_link_source', change)).toEqual({ code: 'unavailable' });
  expect(await call(writer.apiKey, 'prism_link_source', unlink)).toEqual({ code: 'unavailable' });
  expect(await call(maker.apiKey, 'prism_collect_source', input)).toEqual({ code: 'unavailable' });
});

test('MCP edits only reviewed, visible citations and live file bindings, rechecking grants on replay', async () => {
  const { docs, owner, root, hidden, issue, call, agents, tools } = await fixture();
  const writer = issue('write');
  const { apiKey, connection } = writer;
  const actor = agents.authenticate(apiKey);
  await expect(docs.attachments.inventory(actor)).rejects.toThrow('forbidden');
  expect(() => docs.attachments.uses(actor, randomUUID())).toThrow('forbidden');
  for (const access of ['read', 'create', 'suggest']) {
    const names = await tools(issue(access, access).apiKey);
    expect(names).not.toContain(update);
    expect(names).not.toContain('prism_append_source');
  }
  const stamp = (baseVersion: number) => ({ requestId: randomUUID(), baseVersion });
  const makeFile = (name: string) => docs.attachments.upload(owner,
    { id: randomUUID(), name, size: 1, offset: 0 }, Buffer.from('x')).id;
  const secret = docs.sources.write(owner, null, { ...stamp(0), title: 'Private', text: 'Other' });
  const id = docs.sources.write(owner, null, { ...stamp(0), title: 'P', text: 'Evidence', documentId: root.id,
    documentVersion: 1, uploadIds: [makeFile('source.txt')] }).id;
  const privatePin = { sourceId: secret.id, snapshot: 1, locator: 'Private' };
  const expected = { sourceId: id, snapshot: 1, locator: 'Page 2', quote: 'Evidence' };
  docs.write(owner, root.id, { ...stamp(1), citation: privatePin, uploadIds: [makeFile('doc.txt')] });
  const initial = docs.write(owner, root.id, { ...stamp(2), citation: expected });
  const attachment_id = initial.attachments![0]!.id;
  const file = (attachment_id: string) => call(apiKey, 'prism_read_attachment', { attachment_id, offset: 0 });
  const sourceFile = docs.sources.read(owner, id).attachments[0]!.id;
  const document_id = root.id;
  const projection = await call(apiKey, read, { document_id });
  expect(projection.citations).toEqual([expected]);
  const input = { document_id, base_revision: 3, request_id: randomUUID() };
  const remove_citation = { index: 0, expected, view: projection.citationView };
  expect(await call(apiKey, update, { ...input, changes: { remove_citation: { ...remove_citation, expected: privatePin } } }))
    .toEqual({ code: 'unavailable' });
  expect(await call(apiKey, update, { ...input, changes: { remove_citation: { ...remove_citation,
    expected: { ...expected, locator: 'changed' } } } })).toEqual({ code: 'stale_preview' });
  const chunk = { upload_id: randomUUID(), name: 'new.txt', size: 1, offset: 0, base64: 'eQ==' };
  expect(await call(apiKey, 'prism_upload_attachment', chunk)).toMatchObject({ complete: true });
  const changes = { remove_citation, remove_attachment_ids: [attachment_id], upload_ids: [chunk.upload_id] };
  expect(await call(apiKey, update, { ...input, changes: { ...changes, remove_attachment_ids: [sourceFile] } }))
    .toEqual({ code: 'invalid_input' });
  expect((await file(attachment_id)).base64).toBe('eA==');
  const send = () => call(apiKey, update, { ...input, changes });
  expect(await send()).toMatchObject({ revision: 4 });
  expect(await send()).toMatchObject({ revision: 4 });
  expect(docs.read(owner, document_id)).toMatchObject({ citations: [privatePin], attachments: [{ name: 'new.txt' }] });
  expect(await file(attachment_id)).toEqual({ code: 'unavailable' });
  expect(docs.attachments.file(owner, attachment_id).name).toBe('doc.txt');
  const snapshot = { source_id: id, base_version: 1, request_id: randomUUID(), title: 'P', text: 'Evidence',
    remove_attachment_ids: [sourceFile] };
  const append = () => call(apiKey, 'prism_append_source', snapshot);
  expect(await append()).toMatchObject({ version: 2 });
  expect(await append()).toMatchObject({ version: 2 });
  expect(docs.sources.read(owner, id).attachments).toEqual([]);
  expect((await file(sourceFile)).base64).toBe('eA==');
  function grant(access: string) {
    const { sourceVersion, baseVersion } = docs.sources.permissions(owner, id);
    docs.sources.grant(owner, id, { ...stamp(baseVersion), sourceVersion, agentId: connection.id, access });
  }
  grant('read');
  expect(await append()).toEqual({ code: 'forbidden' });
  grant('none');
  expect(await file(sourceFile)).toEqual({ code: 'unavailable' });
  expect(await send()).toEqual({ code: 'unavailable' });
  grant('read');
  const masked = { ...expected, locator: '#doc/' + hidden.id };
  docs.write(owner, document_id, { ...stamp(4), citation: masked });
  const projected = await call(apiKey, read, { document_id });
  const visible = projected.citations[0];
  expect(visible.locator).not.toBe(masked.locator);
  expect(await call(apiKey, update, { ...input, base_revision: 5, request_id: randomUUID(),
    changes: { remove_citation: { index: 0, expected: visible, view: projected.citationView } } })).toEqual({ code: 'stale_preview' });
});

test('trash preview is owner-only, rolls back, rejects stale descendants and preserves separate source permissions', async () => {
  const { app, docs, owner, agents, issue, headers, root, child, hidden, call } = await fixture();
  const { apiKey, connection } = issue('write');
  const actor = agents.authenticate(apiKey);
  const source = docs.sources.write(owner, null, { baseVersion: 0, documentId: root.id, documentVersion: 1,
    title: '独立论文', text: '原文', requestId: randomUUID() });
  const input = (id: string, operation: 'trash' | 'restore') => {
    const { previewToken, baseVersion, treeVersion, sourceVersion } = docs.trash.preview(owner, id, operation);
    return { requestId: randomUUID(), previewToken, baseVersion, treeVersion, sourceVersion, operation };
  };
  expect(() => docs.trash.preview(actor, root.id, 'trash')).toThrow('forbidden');
  expect(() => docs.trash.list(actor)).toThrow('forbidden');
  expect(() => docs.trash.apply(actor, root.id, {})).toThrow('forbidden');
  const path = '/api/v1/documents/' + root.id + '/trash';
  const preview = await app.inject({ url: path + '/preview?operation=trash', headers });
  expect(preview.json()).toMatchObject({ count: 2, sources: 1, connections: [{ name: connection.name, count: 2 }] });
  expect((await app.inject({ url: '/api/v1/trash', headers: { host } })).statusCode).toBe(401);
  const old = input(root.id, 'trash');
  docs.write(owner, child.id, { requestId: randomUUID(), baseVersion: 1, markdown: '更新' });
  expect(() => docs.trash.apply(owner, root.id, old)).toThrow('stale_preview');
  const { previewToken, baseVersion, treeVersion, sourceVersion } =
    (await app.inject({ url: path + '/preview?operation=trash', headers })).json();
  const payload = { operation: 'trash', requestId: randomUUID(), previewToken, baseVersion, treeVersion, sourceVersion };
  const remove = () => app.inject({ method: 'POST', url: path, headers, payload });
  expect((await remove()).statusCode).toBe(200);
  expect((await remove()).json()).toEqual({ id: root.id, operation: 'trash' });
  expect(docs.trash.list(owner).items).toMatchObject([{ id: root.id, count: 2 }]);
  expect(() => docs.read(owner, child.id)).toThrow('missing');
  expect(await call(apiKey, read, { document_id: child.id })).toEqual({ code: 'unavailable' });
  expect(docs.sources.read(actor, source.id).documents).toEqual([]);
  docs.trash.apply(owner, hidden.id, input(hidden.id, 'trash'));
  expect(() => docs.trash.preview(owner, root.id, 'restore')).toThrow('parent_trashed');
  docs.trash.apply(owner, hidden.id, input(hidden.id, 'restore'));
  const restore = input(root.id, 'restore');
  expect(() => docs.read(actor, root.id)).toThrow('missing');
  expect(docs.trash.list(owner).items).toHaveLength(1);
  expect(() => docs.trash.apply(owner, root.id, { ...restore, previewToken: 'changed' })).toThrow('stale_preview');
  expect(() => docs.read(actor, child.id)).toThrow('missing');
  docs.trash.apply(owner, root.id, restore);
  expect(docs.read(actor, child.id).markdown).toBe('更新');
  expect(docs.sources.read(actor, source.id).documents).toMatchObject([{ id: root.id }]);
  expect(docs.trash.list(owner).items).toEqual([]);
});

test('Web and unified MCP expose Chinese fallback and strict mode, the legacy document tool stays literal', async () => {
  const { docs, owner, issue, root, call, app, headers } = await fixture();
  const { apiKey } = issue('read');
  const { id } = docs.write(owner, null, { requestId: randomUUID(), parentId: root.id, baseVersion: 0,
    title: '启动记录', markdown: '安装后无法启动' });
  const query = '安装完打开不了怎么办';
  const web = (options: object) => app.inject({ method: 'POST', url: '/api/v1/search', headers, payload: { query, ...options } });
  const expected = { total: 1, expanded: true, items: [{ id, matchedTerms: expect.arrayContaining(['安装', '无法启动']) }] };
  expect(await call(apiKey, 'prism_search', { query })).toMatchObject(expected);
  expect((await web({})).json()).toMatchObject(expected);
  expect(await call(apiKey, 'prism_search', { query, strict: true })).toMatchObject({ total: 0, items: [] });
  expect((await web({ strict: true })).json()).toMatchObject({ total: 0, items: [] });
  expect((await call(apiKey, search, { query })).items).toEqual([]);
  for (const options of [{ strict: 'false' }, { strict: true, mode: 'hybrid' }]) {
    expect((await web(options)).statusCode).toBe(400);
  }
});

test('the MCP handoff search example returns a corrected version and exact authorized evidence in one call', async () => {
  const { docs, owner, root, issue, call, hidden, headers, app } = await fixture();
  const a = issue('write', 'A'), b = issue('read', 'B');
  const pin = await call(a.apiKey, 'prism_collect_source', {
    request_id: randomUUID(), document_id: root.id, document_version: 1, title: '测试原件', text: '仅在测试机 A 离线首启。',
  });
  const citation = { sourceId: pin.id, snapshot: 1, locator: '测试记录 1', quote: '仅在测试机 A 离线首启。' };
  const doc = await call(a.apiKey, create, { request_id: randomUUID(), parent_id: root.id,
    title: '桌面应用交付复盘', body: '安装后无法启动。Windows 可以发布。', citation });
  const correction = '安装后无法启动，只重建前端无效。补齐运行时解决。\n\n只验证了 Mac 首次启动，Windows 未验证。';
  docs.write(owner, doc.documentId, { requestId: randomUUID(), baseVersion: 1, markdown: correction });
  docs.sources.write(owner, pin.id, { requestId: randomUUID(), baseVersion: 1, title: '新原件', text: '之后的验证' });
  const guide = readFileSync('docs/design/mcp.md', 'utf8').split('## 搜索时取回交接依据')[1]!;
  const tool = JSON.parse(guide.match(/\x60{3}json\n([\s\S]*?)\n\x60{3}/)![1]!) as {
    name: string; arguments: { query: string; context_chars: number; limit: number; kind: string };
  };
  const result = await call(b.apiKey, tool.name, tool.arguments);
  expect(result).toMatchObject({ expanded: true, total: 1, items: [{
    id: doc.documentId, version: 2, path: [{ id: root.id }], anchorId: expect.any(String),
    context: { text: correction, truncated: false, author: { type: 'owner' }, confirmed: false,
      citationsTruncated: false, citations: [{ ...citation, currentVersion: 2, title: '测试原件',
        snapshotPath: '#source/' + pin.id + '/snapshots/1', snapshotUrl: 'http://' + host + '/#source/' + pin.id + '/snapshots/1' }] },
  }] });
  const hit = result.items[0];
  expect(hit.referencePath).toBe('#doc/' + doc.documentId + '/revisions/2/anchors/' + hit.anchorId);
  expect(hit.url).toBe('http://' + host + '/' + hit.referencePath);
  for (const marker of [hidden.id, 'Windows 可以发布', '之后的验证', 'citationView']) expect(JSON.stringify(result)).not.toContain(marker);
  const ordinary = await call(b.apiKey, tool.name, { query: tool.arguments.query, kind: 'document' });
  expect(ordinary.items[0]).not.toHaveProperty('context');
  expect(ordinary.items[0]).not.toHaveProperty('url');
  expect(await call(b.apiKey, tool.name, { ...tool.arguments, limit: 6 })).toEqual({ code: 'invalid_input' });
  expect(await call(b.apiKey, tool.name, { ...tool.arguments, strict: true })).toMatchObject({ total: 0 });
  for (const field of ['context_chars', 'contextChars']) {
    const response = await app.inject({ method: 'POST', url: '/api/v1/search', headers, payload: { [field]: 100 } });
    expect(response.statusCode).toBe(400);
  }
});

test('MCP context keeps complete evidence when paragraphs, quotes and shorter hits leave room', async () => {
  const { docs, owner, root, issue, call } = await fixture();
  const { apiKey } = issue('read');
  const source = (title: string, text: string, author = '') => docs.sources.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, documentId: root.id, documentVersion: 1, title, text, author,
  });
  const length = (text: string) => Array.from(text).length;
  async function lookup(query: string, kind: 'document' | 'source', budget: number, limit = 1) {
    const result = await call(apiKey, 'prism_search', { query, kind, limit, context_chars: budget });
    expect(result.total).toBe(limit);
    const items: { id: string; context: { text: string; citations?: { quote?: string }[] } }[] = result.items;
    expect(items).toHaveLength(limit);
    let used = 0;
    for (const { context } of items) {
      used += length(context.text);
      for (const pin of context.citations ?? []) used += length(pin.quote ?? '');
    }
    expect(used).toBeLessThanOrEqual(budget);
    return items;
  }

  // Reclaim a clipped prefix for the end of a middle paragraph, or the
  // unused space after a short final paragraph for an entire longer quote.
  for (const [query, size, quoteSize, suffix] of [
    ['交接批号', 95, 20, '\n\n' + '后'.repeat(1300)],
    ['记录批号', 31, 82, ''],
  ] as const) {
    const evidence = query.padEnd(size - 7, '正') + '。未测试低温。';
    const quote = '🧪'.repeat(quoteSize);
    const pin = source('依据', quote);
    const doc = docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0, parentId: root.id,
      title: '复盘', markdown: '备'.repeat(8800) + '\n\n' + evidence + suffix,
      citation: { sourceId: pin.id, snapshot: 1, locator: '首段', quote } });
    const [hit] = await lookup(query, 'document', 128);
    expect(hit).toMatchObject({ id: doc.id, context: { text: expect.stringContaining(evidence), truncated: true,
      citations: [{ sourceId: pin.id, snapshot: 1, quote }] } });
    expect(hit!.context.citations![0]).not.toHaveProperty('quoteOmitted');
  }

  const prefix = '检'.repeat(32800) + '\n';
  const match = '校验批号记录' + '试'.repeat(335) + '未测试低温。';
  const titled = source('校验批号日志', prefix + match);
  expect(await lookup('校验批号', 'source', 512)).toMatchObject([
    { id: titled.id, field: 'title', context: { text: expect.stringContaining(match), truncated: true } },
  ]);

  const tail = '批号定值记录' + '液'.repeat(346) + '仅适用于室温标样，未测试低温。';
  const long = source('试验记录（现行）', prefix + tail);
  const short = source('索引', '见附录', '批号定值统计组');
  expect(await lookup('批号定值', 'source', 512, 2)).toMatchObject([
    { id: long.id, context: { text: expect.stringContaining(tail), truncated: true } },
    { id: short.id, context: { text: '见附录', truncated: false } },
  ]);
});

test('unified MCP discovery filters links, tags and source hits before pagination, with offline fallback', async () => {
  const { docs, owner, issue, root, hidden, call } = await fixture();
  const { apiKey } = issue('read');
  const { id } = docs.sources.write(owner, null, { requestId: randomUUID(), documentId: root.id,
    documentVersion: 1, baseVersion: 0, title: 'Atlas 记录', text: '知识来源' });
  docs.write(owner, root.id, { baseVersion: 1, requestId: randomUUID(), tags: ['实践'] });
  const first = await call(apiKey, 'prism_search', { query: 'atlas', limit: 1, mode: 'hybrid' });
  expect(first).toMatchObject({ semantic: 'disabled', total: 2, items: [{ id: root.id }] });
  expect(JSON.stringify(first)).not.toContain(hidden.id);
  const second = await call(apiKey, 'prism_search', { query: 'atlas', limit: 1, mode: 'hybrid', cursor: first.next });
  expect(second.items).toMatchObject([{ kind: 'source', id }]);
  expect(await call(apiKey, 'prism_search', { tag: '实践', root_id: root.id })).toMatchObject({ total: 1, items: [{ id: root.id }] });
  expect(await call(apiKey, 'prism_search', { related: { kind: 'document', id: hidden.id } })).toEqual({ code: 'unavailable' });
  expect(await call(apiKey, 'prism_search', { related: { kind: 'source', id } })).toMatchObject({ total: 1, items: [{ id: root.id }] });
});

test('independent A/B/C retain confirmation only on v2 and cannot replay a reverted paragraph over v4', async () => {
  const { app, headers, root, hidden, issue, docs, owner, call, tools } = await fixture();
  const a = issue('create', 'A');
  const b = issue('read', 'B');
  const c = issue('write', 'C');
  const initial = '## 验证范围\r\n\r\n仅首次安装。\r\n\r\n## 备选\r\n\r\n更换框架未尝试。';
  const input = { request_id: randomUUID(), parent_id: root.id, title: 'Atlas 启动复盘', body: initial };
  const created = await call(a.apiKey, create, input);
  expect(created).toMatchObject({ state: 'accepted', revision: 1 });
  const document_id = created.documentId;
  const path = '/api/v1/documents/' + document_id;
  const correct = '仅在 Apple Silicon 测试机 A 实测首次离线启动。升级未验证。';
  const fixed = initial.replace('仅首次安装。', correct);
  expect((await app.inject({ url: path, method: 'PATCH', headers,
    payload: { requestId: randomUUID(), baseVersion: 1, markdown: fixed } })).statusCode).toBe(200);
  const payload = { requestId: randomUUID(), baseVersion: 2 };
  const confirm = () => app.inject({ url: path + '/confirm', method: 'POST', headers, payload });
  const stamp = (await confirm()).json().confirmedAt;
  expect(stamp).toBeGreaterThan(0);
  expect((await call(b.apiKey, read, { document_id })).confirmedAt).toBe(stamp);
  const refs = await call(c.apiKey, 'prism_list_references', { document_id, kind: 'anchors' });
  const anchor_id = refs.items.find((item: {kind: string}) => item.kind === 'paragraph').anchorId;
  const text = '测试机 A 的离线升级也验证过。';
  const changes = { body: { op: 'replace_paragraph', anchor_id, text } };
  const edit = { request_id: randomUUID(), document_id, changes, base_revision: 2 };
  expect(await call(c.apiKey, update, { ...edit, base_revision: 1 })).toMatchObject({ code: 'revision_conflict', currentRevision: 2 });
  expect(await tools(a.apiKey)).not.toContain(update);
  expect(await tools(b.apiKey)).not.toContain(update);
  expect(await call(c.apiKey, update, { ...edit, document_id: hidden.id })).toEqual({ code: 'unavailable' });
  for (const invalid of ['## 整章替换', '段落一\n\n段落二', '~~~\ntext\n~~~', '   ', correct]) {
    expect(await call(c.apiKey, update, { ...edit, changes: { body: { ...changes.body, text: invalid } } })).toEqual({ code: 'invalid_input' });
  }
  const v3 = await call(c.apiKey, update, edit);
  expect(v3).toEqual({
    state: 'accepted', documentId: document_id, revision: 3,
    url: 'http://127.0.0.1:8787/#doc/' + document_id + '/revisions/3',
    referencePath: '#doc/' + document_id + '/revisions/3',
  });
  expect((await call(b.apiKey, read, { document_id })).body).toBe(fixed.replace(correct, text));
  expect(docs.read(owner, document_id).confirmedAt).toBeUndefined();
  const restored = docs.restore(owner, document_id, { requestId: randomUUID(), baseVersion: 3, sourceVersion: 2, reason: '记录来自另一应用' });
  expect(restored.markdown).toBe(fixed);
  expect(restored.confirmedAt).toBeUndefined();
  expect(await call(c.apiKey, update, edit)).toEqual(v3);
  expect((await confirm()).json().confirmedAt).toBe(stamp);
  expect(docs.read(owner, document_id).version).toBe(4);
  expect(docs.revision(owner, document_id, '2').confirmedAt).toBe(stamp);
  expect(docs.revision(owner, document_id, '3')).toMatchObject({ agentName: 'C', currentVersion: 4 });
  expect((await call(b.apiKey, read, { document_id })).body).toBe(fixed);
  const updates = docs.reviews.changes(owner, { rootId: document_id });
  expect(updates.items.map(item => item.version)).toEqual([4, 3, 2, 1]);
  expect(updates.items[0]?.changes).toContain('restore');
  expect(updates.items[2]?.confirmedAt).toBe(stamp);
  expect(updates.items[1]?.authorId).toBe(c.connection.id);
  expect(docs.reviews.changes(owner, { authorId: c.connection.id }).items).toHaveLength(1);
  expect(docs.reviews.changes(owner, { rootId: document_id, latest: '1' }).items).toHaveLength(1);
  const limited = docs.reviews.changes(owner, { rootId: document_id, limit: '2' });
  expect(docs.reviews.changes(owner, { rootId: document_id, after: limited.next }).items.map(item => item.version)).toEqual([2, 1]);
});

test('a suggestion connection can submit for review without publishing, confirming or gaining write access', async () => {
  const { owner, docs, agents, app, issue, root, hidden, call, headers, tools } = await fixture();
  const proposed = issue('suggest', 'Reviewer');
  const reader = issue('read', 'Reader');
  const suggest = 'prism_suggest_document';
  const { apiKey, connection } = proposed;
  const actor = agents.authenticate(apiKey);
  expect(connection).toMatchObject({ access: 'read', suggestOnly: true });
  expect(await tools(apiKey)).toContain(suggest);
  expect(await tools(reader.apiKey)).not.toContain(suggest);
  for (const tool of [create, update, 'prism_collect_source', 'prism_upload_attachment', 'prism_suggest_skill']) {
    expect(await tools(apiKey)).not.toContain(tool);
  }
  expect(() => docs.write(actor, null, { parentId: root.id, title: '直接创建', baseVersion: 0, requestId: randomUUID() })).toThrow('forbidden');
  expect(() => docs.reviews.list(actor)).toThrow('forbidden');
  expect(() => docs.reviews.confirm(actor, root.id, { requestId: randomUUID(), baseVersion: 1 })).toThrow('forbidden');
  const submit = { request_id: randomUUID(), document_id: root.id, base_revision: 1,
    proposal: { kind: 'child', title: '独立建议', body: '未审材料不应可检索' } };
  expect(await call(apiKey, suggest, { ...submit, document_id: hidden.id })).toEqual({ code: 'unavailable' });
  const first = await call(apiKey, suggest, submit);
  expect(first.state).toBe('pending');
  expect(first).not.toHaveProperty('documentId');
  expect(await call(apiKey, suggest, submit)).toEqual(first);
  expect(await call(apiKey, suggest, { ...submit, proposal: { ...submit.proposal, title: '改' } })).toEqual({ code: 'request_conflict' });
  for (const key of [apiKey, reader.apiKey]) {
    expect((await call(key, 'prism_search', { query: '未审材料' })).total).toBe(0);
  }
  expect((await docs.discovery.run(owner, { query: '未审材料' })).total).toBe(0);
  const path = '/api/v1/proposals';
  expect((await app.inject({ url: path, headers: { host, authorization: 'Bearer ' + apiKey } })).statusCode).toBe(401);
  const queue = (await app.inject({ url: path, headers })).json();
  expect(queue.items).toMatchObject([{ id: first.submissionId, canAccept: true, target: { id: root.id } }]);
  const choice = { decision: 'accept', requestId: randomUUID(), baseVersion: 1 };
  const decide = (body: object) => app.inject({ url: path + '/' + first.submissionId, headers, method: 'POST', payload: body });
  const accepted = (await decide(choice)).json();
  expect(accepted.status).toBe('accepted');
  expect((await decide(choice)).json()).toEqual(accepted);
  expect((await decide({ ...choice, requestId: randomUUID(), decision: 'reject' })).statusCode).toBe(409);
  const target = accepted.result.documentId;
  expect(docs.read(owner, target)).toMatchObject({ version: 1, authorId: connection.id });
  expect(docs.read(owner, target).confirmedAt).toBeUndefined();
  expect((await call(reader.apiKey, 'prism_search', { query: '未审材料' })).total).toBe(1);
  const { id: anchor_id } = docs.references(owner, target).anchors[0]!;
  const amendment = { ...submit, request_id: randomUUID(), document_id: target,
    proposal: { kind: 'paragraph', anchor_id, body: '核对后采纳的原文。' } };
  const second = await call(apiKey, suggest, amendment);
  const pending = docs.reviews.list(owner).items[0]!;
  expect(pending.id).toBe(second.submissionId);
  expect(docs.read(owner, target).version).toBe(1);
  docs.reviews.decide(owner, pending.id, { ...choice, requestId: randomUUID() });
  expect(docs.read(owner, target)).toMatchObject({ version: 2, authorId: connection.id, markdown: amendment.proposal.body });
  expect(docs.reviews.changes(owner, { rootId: target }).items[0]?.changes).toContain('suggestion');
  expect(await call(apiKey, suggest, amendment)).toEqual(second);
  const stale = await call(apiKey, suggest, { ...submit, request_id: randomUUID() });
  docs.write(owner, root.id, { requestId: randomUUID(), baseVersion: 1, markdown: '新的内容' });
  expect(docs.reviews.list(owner).items[0]?.canAccept).toBe(false);
  expect(() => docs.reviews.decide(owner, stale.submissionId, { ...choice, requestId: randomUUID() })).toThrow('conflict');
  docs.reviews.decide(owner, stale.submissionId, { ...choice, requestId: randomUUID(), decision: 'reject' });
  const revoked = await call(apiKey, suggest, { ...submit, request_id: randomUUID(), base_revision: 2 });
  agents.revoke(owner, connection.id);
  expect(() => docs.reviews.decide(owner, revoked.submissionId, { ...choice, requestId: randomUUID(), baseVersion: 2 })).toThrow('conflict');
  expect(docs.reviews.list(owner).items[0]?.canAccept).toBe(false);
  expect(docs.reviews.list(owner, { status: 'accepted' }).items).toHaveLength(2);
  expect(docs.reviews.list(owner, { status: 'rejected' }).items).toHaveLength(1);
});

test('MCP revision preconditions apply before anchor lookup and cannot disclose a hidden document or an older body', async () => {
  const { issue, root, hidden, call, owner, docs, rpc } = await fixture();
  const { apiKey, connection } = issue('read');
  const document_id = root.id;
  const args = { document_id, revision: 1, max_chars: 1 };
  const { id: anchor_id } = docs.references(owner, root.id).anchors[0]!;
  const pinned = 'http://' + host + '/#doc/' + document_id + '/revisions/1';
  const first = await call(apiKey, read, { ...args, anchor_id });
  expect(first).toMatchObject({
    url: pinned + '/anchors/' + anchor_id, currentRevision: 1, revision: 1, confirmed: false, truncated: true,
  });
  expect(first.nextCursor).toBeTruthy();
  const response = await rpc(apiKey, 'tools/call', { name: read, arguments: args }, { host: 'localhost:12345' });
  expect(response.statusCode).toBe(200);
  expect(response.body).toContain(pinned);
  expect(response.body).not.toContain('localhost:12345');
  const update = docs.write(owner, document_id, { requestId: randomUUID(), baseVersion: 1, markdown: '## 已变更' });
  const conflict = { code: 'revision_conflict', documentId: root.id, currentRevision: update.version };
  expect(await call(apiKey, read, args)).toEqual(conflict);
  expect(await call(apiKey, read, { ...args, anchor_id })).toEqual(conflict);
  expect(await call(apiKey, read, { ...args, anchor_id, cursor: first.nextCursor })).toEqual(conflict);
  const continuation = { document_id, anchor_id, cursor: first.nextCursor };
  expect(await call(apiKey, read, continuation)).toEqual(conflict);
  expect(await call(apiKey, read, { ...continuation, revision: 2 })).toEqual({ code: 'invalid_input' });
  expect(await call(apiKey, read, { ...continuation, cursor: first.nextCursor.replace(':1:', ':01:') }))
    .toEqual({ code: 'invalid_input' });
  expect(await call(apiKey, read, { document_id, revision: 3 })).toEqual(conflict);
  expect(await call(apiKey, read, { document_id, revision: 2, anchor_id })).toEqual({ code: 'anchor_missing' });
  expect(await call(apiKey, read, { document_id: hidden.id, revision: 99 })).toEqual({ code: 'unavailable' });
  expect(await call(apiKey, read, { document_id })).toMatchObject({
    body: update.markdown, revision: 2, truncated: false, nextCursor: null, url: pinned.slice(0, -1) + '2',
  });
  const { baseVersion, treeVersion } = docs.tree.permissions(owner, document_id);
  docs.tree.apply(owner, document_id, 'permissions', {
    requestId: randomUUID(), agentId: connection.id, setting: 'none', baseVersion, treeVersion,
  });
  expect(await call(apiKey, read, continuation)).toEqual({ code: 'unavailable' });
});

test('MCP snapshot links use the service address and preserve the untrusted source URL separately', async () => {
  const { issue, root, call, owner, docs } = await fixture();
  const { apiKey } = issue('read');
  const url = 'https://example.invalid/article#part-a';
  const entry = docs.sources.write(owner, null, { requestId: randomUUID(), baseVersion: 0,
    title: '文献', documentId: root.id, documentVersion: 1, text: '原始证据', url });
  docs.sources.write(owner, entry.id, { requestId: randomUUID(), baseVersion: 1, title: '新版', url, text: '修订证据' });
  const path = 'http://' + host + '/#source/' + entry.id + '/snapshots/';
  const args = { source_id: entry.id };
  expect(await call(apiKey, 'prism_read_source', { ...args, snapshot: 1 })).toMatchObject({
    url, snapshotUrl: path + '1', currentVersion: 2, text: '原始证据',
  });
  expect(await call(apiKey, 'prism_read_source', args)).toMatchObject({ url, snapshotUrl: path + '2', text: '修订证据' });
});

test('a continuation keeps a pinned historical source and rechecks its current view and grants', async () => {
  const { issue, root, call, owner, docs } = await fixture();
  const { apiKey, connection } = issue('read');
  const stamp = (baseVersion: number) => ({ requestId: randomUUID(), baseVersion });
  const upload = docs.attachments.upload(owner, {
    id: randomUUID(), name: 'original.txt', size: 1, offset: 0,
  }, Buffer.from('x'));
  const { id } = docs.sources.write(owner, null, {
    ...stamp(0), title: 'Original', text: '🧪原件', documentId: root.id, documentVersion: 1, uploadIds: [upload.id],
  });
  const attachment = docs.sources.read(owner, id).attachments[0]!;
  docs.sources.write(owner, id, {
    ...stamp(1), title: 'Revision', text: '新版', removeAttachmentIds: [attachment.id],
  });
  const tool = 'prism_read_source';
  const first = await call(apiKey, tool, { source_id: id, snapshot: 1, max_chars: 1 });
  expect(first).toMatchObject({ text: '🧪', version: 1, currentVersion: 2, attachments: [attachment] });
  const next = { source_id: id, cursor: first.nextCursor };
  expect(await call(apiKey, tool, next)).toMatchObject({
    text: '原件', version: 1, currentVersion: 2, attachments: [attachment], snapshotUrl: first.snapshotUrl, nextCursor: null,
  });
  expect(await call(apiKey, tool, { ...next, snapshot: 2 })).toEqual({ code: 'cursor_changed' });
  expect(await call(apiKey, tool, { source_id: id })).toMatchObject({ text: '新版', version: 2, attachments: [] });
  docs.sources.write(owner, id, { ...stamp(2), title: 'Current', text: '再次修订' });
  expect(await call(apiKey, tool, next)).toEqual({ code: 'cursor_changed' });
  const { sourceVersion, baseVersion } = docs.sources.permissions(owner, id);
  docs.sources.grant(owner, id, { ...stamp(baseVersion), sourceVersion, agentId: connection.id, access: 'none' });
  expect(await call(apiKey, tool, next)).toEqual({ code: 'unavailable' });
  expect(await call(apiKey, 'prism_read_attachment', { attachment_id: attachment.id, offset: 0 })).toEqual({ code: 'unavailable' });
});

test('MCP browser URLs round-trip as internal citations only for this instance and include offline pins', async () => {
  const { issue, call, root, storage, owner, app, headers, docs } = await fixture();
  const { apiKey } = issue('write');
  const submit = (title: string, body: string) => call(apiKey, create, {
    parent_id: root.id, request_id: randomUUID(), title, body,
  });
  const original = await submit('Original', 'Only in the first version');
  const id = original.documentId;
  const origin = 'http://' + host;
  const hash = '#doc/' + id + '/revisions/1';
  expect(original).toMatchObject({ url: origin + '/' + hash, referencePath: hash });
  const anchor_id = docs.references(owner, id).anchors[0]!.id;
  const pinned = await call(apiKey, read, { document_id: id, anchor_id });
  expect(pinned.referencePath).toBe(hash + '/anchors/' + anchor_id);
  const source = docs.sources.write(owner, null, { requestId: randomUUID(), baseVersion: 0,
    documentId: root.id, documentVersion: 1, title: 'Material', text: 'Old source' });
  const evidence = await call(apiKey, 'prism_read_source', { source_id: source.id });
  expect(evidence.snapshotPath).toBe('#source/' + source.id + '/snapshots/1');
  const external = 'https://other.invalid/' + hash;
  const body = '[pinned](' + pinned.url + ') [again](' + pinned.referencePath + ') [reference][old]\n\n'
    + '[old]: ' + original.url + '\n\n[material](' + evidence.snapshotUrl + ') [outside](' + external + ')';
  const report = await submit('Report', body);
  const reportId = report.documentId;
  await submit('Ignored', '[external](' + external + ') [path](' + origin + '/other/' + hash + ') `[code](' + original.url + ')`');
  const refs = (document_id: string, kind: string) =>
    call(apiKey, 'prism_list_references', { document_id, kind });
  expect((await refs(reportId, 'links')).items).toMatchObject([
    { documentId: id, anchorId: anchor_id, version: 1 }, { documentId: id, version: 1 },
  ]);
  expect((await refs(id, 'backlinks')).items).toHaveLength(2);
  expect((await call(apiKey, 'prism_search', { related: { kind: 'document', id } })).items)
    .toMatchObject([{ id: reportId }]);
  const edit = await call(apiKey, update, { document_id: id, request_id: randomUUID(), base_revision: 1,
    changes: { body: { op: 'replace_paragraph', anchor_id, text: 'New version' } } });
  expect(edit.referencePath).toBe('#doc/' + id + '/revisions/2');
  docs.sources.write(owner, source.id, { requestId: randomUUID(), baseVersion: 1, title: 'Material', text: 'New source' });
  expect((await refs(reportId, 'links')).items).toEqual([]);
  expect((await refs(id, 'backlinks')).items).toEqual([]);
  const web = await app.inject({ url: '/api/v1/documents/' + id + '/references', headers });
  expect(web.json().backlinks).toHaveLength(2);
  const proxy = { ...headers, host: '127.0.0.1:5173', origin: 'http://127.0.0.1:5173' };
  for (const path of ['/references', '/revisions/1']) {
    const proxied = await app.inject({ url: '/api/v1/documents/' + id + path, headers: proxy });
    expect(proxied.json().readingOrigin).toBe(origin);
  }
  expect(docs.read(owner, reportId).markdown).toBe(body);
  const files = markdownExport(storage.documents, owner, origin);
  const get = (path: string) => files.find(file => file.path.endsWith(path))?.content;
  expect(get('history/documents/' + id + '/v1.md')).toContain('Only in the first version');
  expect(get('history/sources/' + source.id + '/v1.md')).toContain('Old source');
  expect(get(reportId + '.md')).toContain(external);
  expect(get(reportId + '.md')).not.toContain(origin);
  expect(get(reportId + '.md')).toContain('#prism-' + anchor_id);
});

test('the MCP guide collects, links and cites a snapshot with replayable receipts and explicit conflicts', async () => {
  const { child, root, issue, call } = await fixture();
  const { apiKey } = issue('write');
  const guide = readFileSync('docs/design/mcp.md', 'utf8').split('## 资料收录与引文示例')[1]!.split('## Skill 如何被发现')[0]!;
  const examples = Array.from(guide.matchAll(/\x60{3}json\n([\s\S]*?)\n\x60{3}/g), match => match[1]!);
  expect(examples).toHaveLength(8);
  const ids = new Map([['atlas', root.id], ['report', child.id]]);
  function run(index: number, sourceVersion?: number) {
    const tool: { name: string; arguments: object } = JSON.parse(examples[index]!, (key, value: unknown) => {
      if (key === 'source_version' && value === 9001) return sourceVersion;
      return typeof value === 'string' ? ids.get(value) ?? value : value;
    });
    return call(apiKey, tool.name, tool.arguments);
  }
  const receipt = await run(0);
  expect(receipt).toMatchObject({ version: 1, duplicate: false });
  ids.set('record-17', receipt.id);
  expect(await run(0)).toEqual(receipt);
  expect(await run(1)).toMatchObject({
    id: receipt.id, version: 1, documents: [{ id: root.id }], text: '测试机 A 首次离线启动成功。未测试升级安装。',
  });
  const before = await run(2);
  expect(before).toMatchObject({ baseVersion: 1, items: [], nextCursor: null });
  const linked = await run(3, before.sourceVersion);
  expect(linked.baseVersion).toBe(1);
  expect(linked.sourceVersion).not.toBe(before.sourceVersion);
  expect(await run(2)).toMatchObject({ ...linked, items: [{ id: receipt.id }] });
  const saved = await run(4);
  expect(saved).toMatchObject({ state: 'accepted', documentId: child.id, revision: 2 });
  expect(await run(3, before.sourceVersion)).toEqual(linked);
  expect(await run(4)).toEqual(saved);
  const report = await run(5);
  expect(report).toMatchObject({
    revision: 2, title: child.title,
    citations: [{ sourceId: receipt.id, snapshot: 1, locator: '第 1 段', quote: '测试机 A 首次离线启动成功。' }],
  });
  expect(await run(6)).toEqual({ code: 'request_conflict' });
  expect(await run(7)).toEqual({ code: 'revision_conflict', documentId: child.id, currentRevision: 2 });
  expect(await run(5)).toEqual(report);
});

test('the Atlas handoff examples in the MCP guide execute through the registered tools with real IDs', async () => {
  const { owner, docs, root, call, issue } = await fixture();
  const a = issue('create', 'A');
  const b = issue('read', 'B');
  const c = issue('write', 'C');
  const template = docs.templates.write(owner, null, { name: '实践经验', description: '', fields: [], markdown: '复盘',
    requestId: randomUUID(), baseVersion: 0, agentIds: [a.connection.id] });
  const guide = readFileSync('docs/design/mcp.md', 'utf8').split('## Atlas 调用示例')[1]!.split('## 服务端必须保证')[0]!;
  const examples = Array.from(guide.matchAll(/\x60{3}json\n([\s\S]*?)\n\x60{3}/g), match => match[1]!);
  const aliases = new Map([
    ['https://wiki.example.invalid', 'http://' + host], ['"atlas"', JSON.stringify(root.id)], ['experience', template.id],
  ]);
  function sample<T = Record<string, unknown>>(index: number): T {
    let raw = examples[index]!;
    for (const [from, to] of aliases) raw = raw.replaceAll(from, to);
    return JSON.parse(raw) as T;
  }
  function run(key: string, index: number) {
    const tool = sample<{ name: string; arguments: object }>(index);
    return call(key, tool.name, tool.arguments);
  }
  expect(examples).toHaveLength(12);
  expect(await call(a.apiKey, 'prism_list_roots')).toMatchObject(sample(0));
  const rule = { name: '项目经验沉淀', description: '项目复盘', action: 'publish', agentIds: [a.connection.id],
    templateId: template.id, requestId: randomUUID(), baseVersion: 0, body: '第一版' };
  const first = docs.skills.write(owner, null, rule);
  docs.skills.write(owner, first.id, { ...rule, requestId: randomUUID(), baseVersion: 1, body: sample(2).body });
  aliases.set('project-review', first.id);
  expect(await run(a.apiKey, 1)).toMatchObject(sample(2));
  expect((await run(a.apiKey, 3)).items).toEqual([]);
  const created = await run(a.apiKey, 4);
  aliases.set('install-review', created.documentId);
  expect(created).toEqual(sample(5));
  expect(await run(a.apiKey, 4)).toEqual(created);
  const actual = docs.read(owner, created.documentId);
  const markdown = actual.markdown.replace('仅验证 macOS ARM64 首次离线启动。', '仅在 Apple Silicon 测试机 A 上验证了首次离线启动。');
  expect(markdown).not.toBe(actual.markdown);
  docs.write(owner, actual.id, { requestId: randomUUID(), baseVersion: actual.version, markdown });
  docs.reviews.confirm(owner, actual.id, { requestId: randomUUID(), baseVersion: 2 });
  const result = await run(b.apiKey, 3);
  expect(result.items).toMatchObject([{ documentId: actual.id, revision: 2 }]);
  const refs = await call(b.apiKey, 'prism_list_references', { document_id: actual.id, kind: 'anchors' });
  const anchor = refs.items.find((item: {kind: string; label: string}) => item.kind === 'paragraph' && item.label.startsWith('仅在'));
  aliases.set('verification', anchor.anchorId);
  expect(await run(b.apiKey, 6)).toMatchObject(sample(7));
  expect(await run(c.apiKey, 8)).toEqual(sample(9));
  const source = docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title: '测试记录 17', parentId: root.id });
  aliases.set('test-17', source.id);
  expect(await run(c.apiKey, 10)).toEqual(sample(11));
  expect(docs.references(owner, actual.id).links).toMatchObject([{ documentId: source.id, version: 1 }]);
  expect(await run(b.apiKey, 6)).toEqual({ ...sample(9), currentRevision: 3 });
  docs.restore(owner, actual.id, { requestId: randomUUID(), baseVersion: 3, sourceVersion: 2 });
  expect(await run(c.apiKey, 10)).toEqual(sample(11));
  expect(docs.read(owner, actual.id)).toMatchObject({ version: 4, markdown });
});
