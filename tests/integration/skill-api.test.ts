import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, onTestFinished, test } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import type {
  AgentAccess, IssuedKey, SkillChange, SkillContent, SkillDetail, SkillEntry, SkillList,
} from '../../packages/contracts/src/index.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const path = '/api/v1/skills';
const list = 'prism_list_skills';
const get = 'prism_get_skill';
const suggest = 'prism_suggest_skill';
const unavailable = { code: 'unavailable' };
const builtin = { skillId: 'prism', version: 1, name: 'prism', description: expect.any(String) };
const rule: SkillContent = {
  name: '项目复盘', description: '按症状查找已有结论', body: '先查重，按授权写入复盘。完成后回读确认修订号。',
};

function publish(agents: IssuedKey[], baseVersion = 0, changes: Partial<SkillContent> = {}): SkillChange {
  return { ...rule, ...changes, action: 'publish', agentIds: agents.map(agent => agent.connection.id),
    baseVersion, requestId: randomUUID() };
}

type Directory = {
  builtin: { skillId: string; version: number; name: string; description: string };
  items: { skillId: string; version: number; name: string; description: string }[];
  nextCursor: string | null;
};
type Rpc<T> = { result?: T; error?: unknown };
type ToolResult<T> = { isError: boolean; structuredContent: T };

async function fixture() {
  const storage = openMemoryStorage();
  const app = buildApp({ storage, localMcp: true });
  onTestFinished(() => app.close());
  const auth = new OwnerAuth(storage.auth);
  const login = await auth.authenticate('setup', {
    username: 'Tester', password: randomUUID(), code: auth.issueCode('setup'),
  });
  if (typeof login === 'string') throw new Error('Owner setup failed');
  const owner = storage.auth.owner()!.id;
  const docs = new Documents(storage.documents);
  const agents = new Agents(storage.agents);
  const page = (title: string) => docs.write(owner, null, { title, baseVersion: 0, requestId: randomUUID() });
  const root = page('Atlas');
  function issue(access: AgentAccess, rootId = root.id) {
    return agents.create(owner, { name: access, access, rootId });
  }
  const host = '127.0.0.1:8787';
  const headers = { host, cookie: 'prism_agent_test_session=' + login.token, origin: 'http://' + host, 'x-prism-request': 'web' };
  const read = (url: string, extra = {}) => app.inject({ url, headers: { ...headers, ...extra } });
  const write = (payload: object, suffix = '', extra = {}) => app.inject({
    method: suffix.startsWith('/') ? 'PATCH' : 'POST', url: path + suffix, payload, headers: { ...headers, ...extra },
  });
  const correct = (id: string, baseVersion: number, markdown: string) => app.inject({
    method: 'PATCH', url: '/api/v1/documents/' + id, payload: { requestId: randomUUID(), baseVersion, markdown }, headers,
  });
  async function save(change: SkillChange, id?: string) {
    const response = await write(change, id ? '/' + id : '');
    expect(response.statusCode).toBe(id ? 200 : 201);
    expect(response.headers['cache-control']).toContain('no-store');
    return response.json<SkillEntry>();
  }
  async function detail(id: string, version?: number) {
    const response = await read(path + '/' + id + (version ? '?version=' + version : ''));
    expect(response.statusCode).toBe(200);
    return response.json<SkillDetail>();
  }
  const rpc = (agent: IssuedKey, method: string, params = {}) => app.inject({
    method: 'POST', url: '/mcp', remoteAddress: '127.0.0.1',
    headers: { host, accept: 'application/json, text/event-stream', authorization: 'Bearer ' + agent.apiKey },
    payload: { jsonrpc: '2.0', id: 1, method, params },
  });
  async function exchange<T>(agent: IssuedKey, method: string, params = {}) {
    const response = await rpc(agent, method, params);
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.body.includes(agent.apiKey)).toBe(false);
    return JSON.parse(response.body.match(/^data: (.+)$/m)?.[1] ?? response.body) as Rpc<T>;
  }
  async function call<T = unknown>(agent: IssuedKey, name: string, args = {}, failed = false): Promise<T> {
    const { result, error } = await exchange<ToolResult<T>>(agent, 'tools/call', { name, arguments: args });
    expect(error).toBeUndefined();
    if (!result) throw new Error('Missing tool result');
    expect(result.isError).toBe(failed);
    return result.structuredContent;
  }
  return { owner, agents, docs, root, page, issue, read, write, correct, save, detail, rpc, exchange, call };
}

test('an authenticated connection gets the same built-in guide as the owner download without publishing anything', async () => {
  const { issue, read, exchange, call, save, owner, agents, rpc, write, root } = await fixture();
  const reader = issue('read');
  const writer = issue('write');
  const url = path + '/prism/export?release=';
  const file = readFileSync('packages/core/skills/prism/SKILL.md', 'utf8').replaceAll('\r\n', '\n');
  const download = await read(url + '1');
  expect(download.statusCode).toBe(200);
  expect(download.body).toBe(file);
  expect(download.headers['content-disposition']).toBe('attachment; filename="SKILL.md"');
  expect((await read(url + '1', { cookie: '' })).statusCode).toBe(401);
  expect((await read(path)).json()).toEqual({ items: [], next: null });
  const directory = await call<Directory>(reader, list);
  expect(directory).toEqual({ builtin, items: [], nextCursor: null });
  const args = { skill_id: directory.builtin.skillId, version: directory.builtin.version };
  const guide = await call<SkillContent>(reader, get, args);
  expect(guide).toEqual({ ...directory.builtin, body: expect.any(String) });
  expect(file).toBe(['---', 'name: prism', 'description: ' + guide.description, '---', '', guide.body, ''].join('\n'));
  const init = async (client: IssuedKey) => (await exchange<{ instructions: string }>(client, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'reader', version: '1' },
  })).result?.instructions;
  expect(await init(reader)).toBe(guide.body);
  expect(await call(writer, get, { skill_id: 'prism' })).toEqual(guide);
  const changed = { code: 'skill_changed', currentVersion: 1 };
  expect(await call(reader, get, { ...args, version: 2 }, true)).toEqual(changed);
  const stale = await read(url + '2');
  expect(stale.statusCode).toBe(409);
  expect(stale.json()).toEqual({ error: changed.code, currentVersion: 1 });
  expect((await write(publish([writer], 1), '/prism')).statusCode).toBe(404);
  expect(await call(writer, suggest, { ...args, request_id: randomUUID(), text: '更新' }, true)).toEqual(unavailable);

  // Names are not identities. Publishing an identically named rule must not alter initialization.
  const custom = await save(publish([reader], 0, { name: 'prism', parentId: root.id }));
  expect(await init(reader)).toBe(guide.body);
  expect(await init(writer)).toBe(guide.body);
  expect(await call(reader, list)).toEqual({
    builtin, items: [{ skillId: custom.id, name: 'prism', description: rule.description, version: 1 }], nextCursor: null,
  });
  expect(await call(reader, get, { skill_id: custom.id })).toMatchObject({ body: rule.body, parentId: root.id });
  expect(await call(writer, get, { skill_id: custom.id }, true)).toEqual(unavailable);
  expect(await call(reader, get, args)).toEqual(guide);
  agents.revoke(owner, reader.connection.id);
  for (const name of [list, get]) {
    const denied = await rpc(reader, 'tools/call', { name, arguments: name === list ? {} : args });
    expect(denied.statusCode).toBe(401);
  }
  expect((await rpc(reader, 'initialize')).statusCode).toBe(401);
});

test('only the signed-in owner can manage rules and private drafts cannot be read, suggested against or exported', async () => {
  const { owner, agents, issue, read, write, save, detail, call } = await fixture();
  const writer = issue('write');
  const revoked = issue('read');
  agents.revoke(owner, revoked.connection.id);
  const draft: SkillChange = { ...rule, action: 'draft', requestId: randomUUID(), baseVersion: 0 };
  expect((await write(draft, '', { cookie: '' })).statusCode).toBe(401);
  expect((await write(draft, '', { origin: 'https://example.invalid' })).statusCode).toBe(403);
  const item = await save(draft);
  const url = path + '/' + item.id;
  for (const route of [path, path + '/agents', url, url + '/export?release=1']) {
    expect((await read(route, { cookie: '', authorization: 'Bearer ' + writer.apiKey })).statusCode).toBe(401);
  }
  expect((await read(path + '/agents')).json()).toEqual({ items: [{ id: writer.connection.id, name: 'write' }] });
  expect(item).toMatchObject({ ...rule, action: 'draft', version: 1, release: 0, publishedVersion: null, agentIds: [] });
  expect(await save(draft)).toEqual(item);
  expect((await write({ ...draft, name: '不同请求' })).statusCode).toBe(409);
  expect((await detail(item.id)).versions).toHaveLength(1);
  expect((await read(url + '/export?release=1')).statusCode).toBe(404);
  expect(await call(writer, list)).toEqual({ builtin, items: [], nextCursor: null });
  expect(await call(writer, get, { skill_id: item.id, version: 1 }, true)).toEqual(unavailable);
  expect(await call(writer, suggest, {
    skill_id: item.id, version: 1, request_id: randomUUID(), text: '尝试建议',
  }, true)).toEqual(unavailable);
  for (const bad of [path + '?owner=forged', path + '?limit=0', path + '?limit=1&limit=1', path + '/agents?after=x',
    url + '?version=1&version=2', url + '/export', url + '/export?release=1&release=2', url + '/export?version=1',
    url + '/export?release=1&agentId=x', url + '?owner=x']) {
    expect((await read(bad)).statusCode).toBe(400);
  }
  for (const value of ['0', '-1', '01', '1e1', '9007199254740992', '']) {
    expect((await read(url + '?version=' + value)).statusCode).toBe(400);
    expect((await read(url + '/export?release=' + value)).statusCode).toBe(400);
  }
  expect((await write(draft, '?publish=1')).statusCode).toBe(400);
  expect((await write(publish([writer], 1), '/' + item.id + '?version=1')).statusCode).toBe(400);
  expect((await write({ ...draft, ownerId: owner })).statusCode).toBe(400);
  expect((await write(publish([revoked], 1), '/' + item.id)).statusCode).toBe(404);
});

test('the latest draft stays private and exports carry only the current release under fixed download headers', async () => {
  const { issue, read, write, save, detail, call } = await fixture();
  const reader = issue('read');
  const first = await save({ action: 'draft', ...rule, body: '仅所有者草稿', requestId: randomUUID(), baseVersion: 0 });
  const publication = publish([reader], 1);
  const shared = await save(publication, first.id);
  expect(shared).toMatchObject({ version: 2, release: 1, publishedVersion: 2 });
  expect(await save(publication, first.id)).toEqual(shared);
  const secret = '尚未发布的第二版';
  const draft = await save({ action: 'draft', ...rule, name: secret, body: secret, requestId: randomUUID(), baseVersion: 2 }, first.id);
  expect(draft).toMatchObject({ version: 3, release: 1, publishedVersion: 2 });
  expect((await write(publish([reader], 2), '/' + first.id)).statusCode).toBe(409);
  expect((await detail(first.id, 1)).entry).toEqual(first);
  expect((await detail(first.id)).versions.map(item => item.version)).toEqual([3, 2, 1]);
  expect(await call(reader, get, { skill_id: first.id, version: 1 })).toEqual({ skillId: first.id, version: 1, ...rule });
  expect(await call(reader, list)).toEqual({
    builtin, items: [{ skillId: first.id, version: 1, name: rule.name, description: rule.description }], nextCursor: null,
  });
  const download = path + '/' + first.id + '/export?release=1';
  const file = await read(download);
  expect(file.statusCode).toBe(200);
  expect(file.headers).toMatchObject({
    'content-type': 'text/markdown; charset=utf-8', 'content-disposition': 'attachment; filename="SKILL.md"',
    'content-security-policy': "default-src 'none'; sandbox", 'cross-origin-resource-policy': 'same-origin',
    'x-content-type-options': 'nosniff', 'cache-control': 'no-store, no-transform',
  });
  expect(file.body).toContain('name: prism-' + first.id);
  expect(file.body).toContain('Prism · ' + first.id + ' · v1');
  expect(file.body).toContain(rule.body);
  for (const value of [secret, '仅所有者草稿', reader.connection.id, reader.apiKey]) expect(file.body.includes(value)).toBe(false);
  await save(publish([reader], 3, { body: '修订后的规则' }), first.id);
  const stale = await read(download);
  expect(stale.statusCode).toBe(409);
  expect(stale.headers['content-disposition']).toBeUndefined();
  expect(stale.json()).toEqual({ error: 'skill_changed', currentVersion: 2 });
  expect(await call(reader, get, { skill_id: first.id, version: 1 }, true)).toEqual({ code: 'skill_changed', currentVersion: 2 });
  expect(await call(reader, get, { skill_id: first.id })).toMatchObject({ version: 2, body: '修订后的规则' });
});

test('pagination excludes unshared rules and rollback explicitly replaces the recipient list before disablement', async () => {
  const { issue, save, read, call } = await fixture();
  const a = issue('read');
  const b = issue('write');
  const first = await save(publish([a]));
  const hidden = await save(publish([b], 0, { name: '个人规则' }));
  const second = await save(publish([a], 0, { name: '复核规则' }));
  const later = issue('create');
  expect(await call(later, list)).toEqual({ builtin, items: [], nextCursor: null });
  const page = await call<Directory>(a, list, { limit: 1 });
  expect(page.items).toHaveLength(1);
  expect(page.nextCursor).toEqual(page.items[0]!.skillId);
  const last = await call<Directory>(a, list, { limit: 1, cursor: page.nextCursor });
  expect(page.builtin).toEqual(builtin);
  expect(last.builtin).toEqual(page.builtin);
  expect(last.nextCursor).toBeNull();
  expect([...page.items, ...last.items].map(item => item.skillId).sort()).toEqual([first.id, second.id].sort());
  expect(await call(a, list, { cursor: hidden.id }, true)).toEqual(unavailable);
  const all = (await read(path + '?limit=2')).json<SkillList>();
  expect(all.items).toHaveLength(2);
  expect(all.next).toEqual(all.items[1]!.id);
  expect((await read(path + '?after=' + all.next)).json<SkillList>().items).toHaveLength(1);
  await save(publish([a], 1, { body: '新版' }), first.id);
  const rollback = await save({
    action: 'rollback', sourceVersion: 1, requestId: randomUUID(), baseVersion: 2, agentIds: [b.connection.id],
  }, first.id);
  expect(rollback).toMatchObject({ release: 3, version: 3, body: rule.body, rollbackFrom: 1 });
  expect(await call(a, get, { skill_id: first.id, version: 1 }, true)).toEqual(unavailable);
  expect(await call(b, get, { skill_id: first.id })).toEqual({ ...rule, skillId: first.id, version: 3 });
  await save({ action: 'disable', baseVersion: 3, requestId: randomUUID() }, first.id);
  expect(await call(b, get, { skill_id: 'prism' })).toMatchObject(builtin);
  expect(await call(b, get, { skill_id: first.id, version: 3 }, true)).toEqual(unavailable);
  expect((await read(path + '/' + first.id + '/export?release=3')).statusCode).toBe(404);
});

test('parent and template suggestions reflect current visibility and static copies omit internal routes', async () => {
  const { owner, root, docs, issue, page, save, read, call } = await fixture();
  const allowed = issue('create');
  const other = issue('create', page('另一个项目').id);
  const template = docs.templates.write(owner, null, {
    name: '验证记录', markdown: '仅可见模板', baseVersion: 0, requestId: randomUUID(), agentIds: [allowed.connection.id],
  });
  const route = '#doc/' + root.id;
  const ruleId = (await save(publish([allowed, other], 0, {
    parentId: root.id, templateId: template.id, name: '复盘 ' + route, description: '任务 "查重" ' + route,
    body: '提交到 ' + route + '/revisions/1 或复核 #source/hidden/snapshots/2',
  }))).id;
  const args = { skill_id: ruleId, version: 1 };
  expect(await call(allowed, get, args)).toMatchObject({ parentId: root.id, templateId: template.id, name: '复盘 ' + route });
  const hidden = await call(other, get, args);
  expect(hidden).toEqual({ skillId: ruleId, version: 1, name: '复盘 #unavailable',
    description: '任务 "查重" #unavailable', body: '提交到 #unavailable 或复核 #unavailable' });
  expect(JSON.stringify(await call(other, list))).not.toContain(root.id);
  expect(await call(other, 'prism_get_template', { template_id: template.id }, true)).toEqual(unavailable);
  expect(await call(other, 'prism_create_document', {
    parent_id: root.id, request_id: randomUUID(), body: '越权写入',
  }, true)).toEqual(unavailable);
  const file = await read(path + '/' + ruleId + '/export?release=1');
  expect(file.statusCode).toBe(200);
  expect(file.body).toContain('description: ' + JSON.stringify('任务 "查重" #unavailable'));
  for (const value of [template.id, root.id, 'hidden', '仅可见模板']) expect(file.body).not.toContain(value);
  docs.templates.write(owner, template.id, {
    name: template.name, markdown: template.markdown, baseVersion: 1, requestId: randomUUID(), agentIds: [],
  });
  const changed = await call(allowed, get, args);
  expect(changed).toHaveProperty('parentId', root.id);
  expect(changed).not.toHaveProperty('templateId');
  const { baseVersion, treeVersion } = docs.tree.permissions(owner, root.id);
  docs.tree.apply(owner, root.id, 'permissions', {
    requestId: randomUUID(), baseVersion, treeVersion, agentId: allowed.connection.id, setting: 'none',
  });
  expect(await call(allowed, get, args)).toEqual(hidden);
});

test('only create and write connections may suggest changes and replay cannot update the published rule', async () => {
  const { owner, agents, issue, save, detail, call, exchange } = await fixture();
  const reader = issue('read');
  const author = issue('create');
  const writer = issue('write');
  const shared = await save(publish([reader, author, writer]));
  const args = { skill_id: shared.id, version: 1, request_id: randomUUID(), text: '先检查现有证据。' };
  const names = async (agent: IssuedKey) => {
    const { result } = await exchange<{ tools: { name: string }[] }>(agent, 'tools/list');
    return result!.tools.map(tool => tool.name).filter(name => name.includes('skill'));
  };
  expect(await names(reader)).toEqual([list, get]);
  expect(await names(author)).toEqual([list, get, suggest]);
  expect(await names(writer)).toEqual([list, get, suggest]);
  for (const [agent, input] of [[reader, args], [writer, { ...args, action: 'publish' }]] as const) {
    const denied = await exchange<ToolResult<unknown>>(agent, 'tools/call', { name: suggest, arguments: input });
    expect(denied.result?.isError || denied.error).toBeTruthy();
  }
  const first = await call<{ id: string }>(author, suggest, args);
  expect(first).toEqual({ id: expect.any(String) });
  expect(await call(author, suggest, args)).toEqual(first);
  expect(await call(author, suggest, { ...args, text: '换参数' }, true)).toEqual({ code: 'request_conflict' });
  expect(await call(writer, suggest, { ...args, text: ' ' }, true)).toEqual({ code: 'invalid_input' });
  const second = await call<{ id: string }>(writer, suggest, { ...args, text: '保留失败记录' });
  expect(second.id).not.toBe(first.id);
  const current = await detail(shared.id);
  expect(current.entry).toEqual(shared);
  expect(current.versions).toHaveLength(1);
  expect(current.suggestions).toHaveLength(2);
  expect(current.suggestions).toEqual(expect.arrayContaining([
    expect.objectContaining({ ...first, release: 1, agentName: 'create', text: args.text }),
    expect.objectContaining({ ...second, release: 1, agentName: 'write', text: '保留失败记录' }),
  ]));
  expect(await call(reader, get, { skill_id: shared.id })).toEqual({ ...rule, skillId: shared.id, version: 1 });
  await save(publish([author], 1, { body: '新内容' }), shared.id);
  expect(await call(author, suggest, args, true)).toEqual({ code: 'skill_changed', currentVersion: 2 });
  expect(await call(writer, suggest, args, true)).toEqual(unavailable);
  agents.revoke(owner, author.connection.id);
  expect((await detail(shared.id)).suggestions).toHaveLength(2);
});

test('one client writes once, the owner corrects the report, and the next client reloads the rule and scoped revision', async () => {
  const { owner, agents, issue, page, root, save, read, call, rpc, correct } = await fixture();
  const hidden = page('其他项目缺少运行时依赖');
  const author = issue('create');
  const reader = issue('read');
  const shared = await save(publish([author, reader], 0, { parentId: root.id }));
  const directory = await call<Directory>(author, list);
  const { skillId, version } = directory.items[0]!;
  const ruleArgs = { skill_id: skillId, version };
  const guide = await call<{ body: string; parentId: string }>(author, get, ruleArgs);
  expect(guide).toMatchObject({ body: rule.body, parentId: root.id });
  const query = { query: '缺少运行时依赖' };
  expect(await call(author, 'prism_search', query)).toMatchObject({ items: [], total: 0 });
  const create = {
    parent_id: guide.parentId, request_id: randomUUID(), title: '安装失败复盘',
    body: '缺少运行时依赖。已验证测试机 A 与 B 的首次启动。',
  };
  const receipt = await call<{ documentId: string; revision: number }>(author, 'prism_create_document', create);
  expect(await call(author, 'prism_create_document', create)).toEqual(receipt);
  const doc = { document_id: receipt.documentId };
  expect(await call(author, 'prism_read_document', doc)).toMatchObject({ body: create.body, revision: 1 });
  const copy = await read(path + '/' + shared.id + '/export?release=1');
  expect(copy.body).toContain(guide.body);
  expect(await call(reader, get, ruleArgs)).toEqual(guide);
  const correction = '缺少运行时依赖。只验证了测试机 A 的首次启动，测试机 B 尚未验证。';
  const updated = await correct(receipt.documentId, receipt.revision, correction);
  expect(updated.statusCode).toBe(200);
  expect(updated.json()).toMatchObject({ id: receipt.documentId, version: 2, markdown: correction });
  const replacement = '读取当前版并核对测试环境和未验证范围。';
  await save(publish([author, reader], 1, { parentId: root.id, body: replacement }), shared.id);
  expect(copy.body).not.toContain(replacement);
  agents.revoke(owner, author.connection.id);
  for (const [name, args] of [[get, ruleArgs], ['prism_create_document', create], ['prism_read_document', doc]] as const) {
    const denied = await rpc(author, 'tools/call', { name, arguments: args });
    expect(denied.statusCode).toBe(401);
    expect(denied.body).not.toContain(create.body);
  }
  expect(await call(reader, get, ruleArgs, true)).toEqual({ code: 'skill_changed', currentVersion: 2 });
  const refreshed = await call<Directory>(reader, list);
  expect(refreshed.items).toMatchObject([{ skillId, version: 2 }]);
  expect(await call(reader, get, { skill_id: skillId, version: refreshed.items[0]!.version }))
    .toMatchObject({ body: replacement, version: 2, parentId: root.id });
  expect(await call(reader, 'prism_search', query)).toMatchObject({
    total: 1, items: [{ id: receipt.documentId, version: 2, snippet: correction }],
  });
  expect(await call(reader, 'prism_read_document', doc)).toMatchObject({ body: correction, revision: 2 });
  expect(await call(reader, 'prism_read_document', { document_id: hidden.id }, true)).toEqual(unavailable);
});
