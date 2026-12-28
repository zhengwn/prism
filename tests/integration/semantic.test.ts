import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { expect, onTestFinished, test, vi } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { embeddingFromEnv } from '../../apps/server/src/embedding.js';
import { Agents, Documents, OwnerAuth, type EmbeddingProvider } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const owner = 'owner';
const query = '别人的电脑上打不开';
const hybrid = { query, mode: 'hybrid' };
const cause = '安装包缺少运行时依赖。';
const evidence = '干净环境需要补齐动态库。';

// Fixed directions test routing, cosine scoring and isolation, not real model quality.
function direction(text: string) {
  if (text === query || text === cause) return [3, 0];
  if (text === evidence) return [4, 3];
  return [0, 2];
}

function model(key = 'fixture-v1') {
  const calls: string[][] = [];
  return {
    key, calls,
    async embed(inputs: string[]) {
      calls.push(inputs);
      return inputs.map(direction);
    },
  };
}

// Hold a particular response until a second operation commits, without timing assumptions.
function paused(batch: number) {
  const fake = model();
  let enter!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return {
    ...fake, started, release,
    async embed(inputs: string[]) {
      const response = await fake.embed(inputs);
      if (fake.calls.length === batch) {
        enter();
        await waiting;
      }
      return response;
    },
  };
}

function fixture(provider?: EmbeddingProvider) {
  const storage = openMemoryStorage();
  onTestFinished(() => storage.close());
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const docs = new Documents(storage.documents, undefined, provider);
  const agents = new Agents(storage.agents);
  const page = (title: string, markdown: string, parentId: string | null = null) =>
    docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title, markdown, parentId });
  const source = (title: string, text: string) =>
    docs.sources.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title, text });
  function reader(rootId: string) {
    const { apiKey, connection } = agents.create(owner, { name: 'Reader', rootId });
    return { actor: agents.authenticate(apiKey), id: connection.id };
  }
  function permission(id: string, agentId: string, setting: 'read' | 'none') {
    const { treeVersion, baseVersion } = docs.tree.permissions(owner, id);
    docs.tree.apply(owner, id, 'permissions', { requestId: randomUUID(), treeVersion, baseVersion, agentId, setting });
  }
  function grant(id: string, agentId: string, access: 'read' | 'none') {
    const { sourceVersion, baseVersion } = docs.sources.permissions(owner, id);
    docs.sources.grant(owner, id, { requestId: randomUUID(), sourceVersion, baseVersion, agentId, access });
  }
  return { storage, docs, agents, page, source, reader, permission, grant };
}

test('hybrid search reaches only the configured loopback model and keeps full-text results when disabled or unavailable', async () => {
  const calls: string[][] = [];
  let fail = false;
  const service = createServer(async (request, reply) => {
    const { input } = await json(request) as { input: string[] };
    calls.push(input);
    if (fail) return reply.writeHead(503).end('private diagnostic');
    const data = input.map((text, index) => ({ index, embedding: direction(text) }));
    reply.setHeader('Content-Type', 'application/json').end(JSON.stringify({ data: data.reverse() }));
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  onTestFinished(() => new Promise<void>(resolve => service.close(() => resolve())));
  const address = service.address();
  if (!address || typeof address === 'string') throw new Error('Missing local port');
  const provider = embeddingFromEnv({
    PRISM_EMBEDDING_URL: 'http://127.0.0.1:' + address.port + '/v1/embeddings', PRISM_EMBEDDING_MODEL: 'fixture',
  });
  const { docs, storage, page, source } = fixture(provider);
  const report = page('启动复盘', '本机正常。\n\n' + cause);
  const paper = source('测试记录', evidence);
  page('其他', '编译优化');
  const literal = { query: '运行时', mode: 'hybrid' };
  const offline = new Documents(storage.documents);
  const found = await offline.discovery.run(owner, literal);
  expect(found).toMatchObject({ semantic: 'disabled', total: 1, items: [{ id: report.id, field: 'body' }] });
  expect(await docs.discovery.run(owner, { query })).toEqual({ items: [], total: 0, next: null, semantic: 'off' });
  expect(await docs.discovery.run(owner, { mode: 'hybrid', tag: '未设置' })).toMatchObject({ semantic: 'off' });
  expect(calls).toEqual([]);
  const results = await docs.discovery.run(owner, hybrid);
  expect(results).toMatchObject({ semantic: 'ready', total: 2, items: [
    { kind: 'document', id: report.id, field: 'semantic', snippet: cause, anchorId: expect.any(String), version: 1 },
    { kind: 'source', id: paper.id, field: 'semantic', snippet: evidence, version: 1 },
  ] });
  expect(docs.read(owner, report.id, results.items[0]!.anchorId).markdown.trim()).toBe(cause);
  expect(calls[0]).toEqual([query]);
  fail = true;
  expect(await docs.discovery.run(owner, literal)).toEqual({ ...found, semantic: 'unavailable' });
});

test('semantic snippets resolve list, quote and continuation lines to their original paragraphs only', async () => {
  const { docs, page, reader } = fixture({
    key: 'line-fixture',
    async embed(texts) {
      return texts.map(text => direction(text.includes(cause) ? cause : text));
    },
  });
  const root = page('项目', '');
  const { actor } = reader(root.id);
  const reports = [
    page('列表', '- 备注\n- ' + cause, root.id),
    page('引用', '> ' + cause, root.id),
    page('续行', '🧭\r\n' + cause, root.id),
    page('代码', '正文\n\n```\n' + cause + '\n```\n\n正文', root.id),
  ];
  const found = await docs.discovery.run(actor, hybrid);
  expect(found.total).toBe(reports.length);
  for (const report of reports) {
    const hit = found.items.find(item => item.id === report.id)!;
    expect(hit.field).toBe('semantic');
    expect(hit.snippet).toContain(cause);
    if (report.title === '代码') expect(hit.anchorId).toBeUndefined();
    else {
      expect(hit.anchorId, report.title).toBeDefined();
      expect(docs.read(actor, hit.id, hit.anchorId, hit.version).markdown).toBe(
        report.title === '续行' ? report.markdown : cause);
    }
  }
});

test('hidden documents, sources, historical text and route identifiers never reach the model or a replayed cursor', async () => {
  const fake = model();
  const { docs, page, source, reader, grant, permission } = fixture(fake);
  const privatePage = page('隐藏父页', '私密正文');
  const privateSource = source('未授权原件', '私下记录');
  const root = page('共享复盘', '旧稿禁止发送', privatePage.id);
  const readerA = reader(root.id);
  const hidden = page('仅所有者', '敏感分支', root.id);
  permission(hidden.id, readerA.id, 'none');
  const publicSource = source('公开资料', evidence);
  grant(publicSource.id, readerA.id, 'read');
  docs.write(owner, root.id, { requestId: randomUUID(), baseVersion: 1,
    markdown: cause + '\n\n[线索](#doc/' + hidden.id + ') #source/' + privateSource.id });
  const request = { ...hybrid, limit: 1 };
  const first = await docs.discovery.run(readerA.actor, request);
  expect(first).toMatchObject({ total: 2, next: expect.any(String), items: [{ id: root.id, path: [], version: 2 }] });
  expect(fake.calls.flat()).toEqual(expect.arrayContaining([query, cause, evidence]));
  const next = { ...request, cursor: first.next };
  const second = await docs.discovery.run(readerA.actor, next);
  expect(second.items).toMatchObject([{ id: publicSource.id }]);
  expect(await docs.discovery.run(readerA.actor, next)).toEqual(second);
  const visible = JSON.stringify([fake.calls, first, second]);
  for (const secret of [privatePage.id, hidden.id, privateSource.id, '隐藏父页', '私密正文', '仅所有者',
    '敏感分支', '未授权原件', '私下记录', '旧稿禁止发送']) expect(visible).not.toContain(secret);
  grant(publicSource.id, readerA.id, 'none');
  fake.calls.length = 0;
  await expect(docs.discovery.run(readerA.actor, next)).rejects.toThrow('cursor_changed');
  expect(await docs.discovery.run(readerA.actor, hybrid)).toMatchObject({ total: 1, items: [{ id: root.id }] });
  expect(fake.calls.flat()).not.toContain(evidence);
});

test('only changed passages are recomputed and cache reuse is scoped to model and principal', async () => {
  const fake = model();
  const { storage, docs, page, reader } = fixture(fake);
  const report = page('复盘', cause + '\n\n备注\n\n备注');
  const run = () => docs.discovery.run(owner, hybrid);
  const initial = await run();
  expect(fake.calls).toEqual([[query], ['复盘', cause, '备注']]);
  fake.calls.length = 0;
  expect(await run()).toEqual(initial);
  expect(fake.calls).toEqual([[query]]);
  const edit = { requestId: randomUUID(), baseVersion: 1, markdown: cause + '\n\n已复验' };
  docs.write(owner, report.id, edit);
  docs.write(owner, report.id, edit);
  fake.calls.length = 0;
  expect(await run()).toMatchObject({ items: [{ version: 2 }] });
  expect(fake.calls).toEqual([[query], ['已复验']]);
  const other = model('fixture-v2');
  await new Documents(storage.documents, undefined, other).discovery.run(owner, hybrid);
  expect(other.calls).toEqual([[query], ['复盘', cause, '已复验']]);
  fake.calls.length = 0;
  await docs.discovery.run(reader(report.id).actor, hybrid);
  expect(fake.calls).toEqual(other.calls);
  fake.calls.length = 0;
  docs.restore(owner, report.id, { requestId: randomUUID(), baseVersion: 2, sourceVersion: 1 });
  expect(await run()).toMatchObject({ items: [{ version: 3 }] });
  expect(fake.calls).toEqual([[query]]);
});

test('the same model name can change dimensions without mixing cached passages or extending a cursor', async () => {
  const fake = model();
  let wide = false;
  const { docs, page, storage } = fixture({
    ...fake,
    async embed(texts) {
      const vectors = await fake.embed(texts);
      return wide ? vectors.map(vector => [...vector, 0]) : vectors;
    },
  });
  page('复盘', cause);
  page('记录', evidence);
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  // Seed a pre-dimension cache entry. A compatible query may reuse it without changing the stored row.
  const library = storage.documents.library(owner)!;
  const previous = hash(JSON.stringify([fake.key, 'owner']));
  storage.documents.searchIndex.remember(library, previous, hash(cause), [1, 0]);
  const run = () => docs.discovery.run(owner, { ...hybrid, limit: 1 });
  const first = await run();
  expect(first).toMatchObject({ semantic: 'ready', total: 2, next: expect.any(String) });
  expect(fake.calls).toEqual([[query], ['复盘', '记录', evidence]]);

  wide = true;
  fake.calls.length = 0;
  await expect(docs.discovery.run(owner, { ...hybrid, cursor: first.next })).rejects.toThrow('cursor_changed');
  expect(fake.calls).toEqual([[query]]);
  fake.calls.length = 0;
  expect(await run()).toEqual(first);
  expect(fake.calls).toEqual([[query], ['复盘', cause, '记录', evidence]]);
  fake.calls.length = 0;
  expect(await run()).toEqual(first);
  wide = false;
  expect(await run()).toEqual(first);
  expect(fake.calls).toEqual([[query], [query]]);
  expect(storage.documents.searchIndex.vector(library, previous, hash(cause))).toEqual([1, 0]);
});

test('the passage budget reports partial recall and a second pass finishes the remaining content', async () => {
  const fake = model();
  const { docs, page } = fixture(fake);
  const lines = Array.from({ length: 100 }, (_, i) => '合成记录 ' + i);
  const report = page('大文档', [...lines, cause].join('\n\n'));
  const first = await docs.discovery.run(owner, hybrid);
  expect(first).toMatchObject({ total: 0, semantic: 'partial' });
  const indexed = fake.calls.slice(1).flat();
  expect(indexed).toHaveLength(96);
  expect(fake.calls.every(texts => texts.length <= 16)).toBe(true);
  fake.calls.length = 0;
  expect(await docs.discovery.run(owner, hybrid)).toMatchObject({
    semantic: 'ready', total: 1, items: [{ id: report.id, snippet: cause }],
  });
  expect([...indexed, ...fake.calls.slice(1).flat()]).toEqual(['大文档', ...lines, cause]);
});

test('paging a partial search leaves new semantic hits for a fresh search', async () => {
  const fake = model();
  const { docs, page } = fixture(fake);
  const literal = page(query, '');
  const match = page('已索引的线索', evidence);
  const lines = Array.from({ length: 100 }, (_, i) => '合成记录 ' + i);
  const late = page('后续线索', [...lines, cause].join('\n\n'));
  const first = await docs.discovery.run(owner, { ...hybrid, limit: 1 });
  expect(first).toMatchObject({ semantic: 'partial', total: 2, items: [{ id: literal.id }], next: expect.any(String) });
  const next = { ...hybrid, cursor: first.next };
  fake.calls.length = 0;
  const second = await docs.discovery.run(owner, next);
  expect(second).toMatchObject({ semantic: 'partial', total: 2, items: [{ id: match.id }], next: null });
  expect(fake.calls).toEqual([[query]]);
  expect(await docs.discovery.run(owner, next)).toEqual(second);
  expect(await docs.discovery.run(owner, hybrid)).toMatchObject({
    semantic: 'ready', total: 3, items: [{ id: literal.id }, { id: late.id }, { id: match.id }],
  });
  await expect(docs.discovery.run(owner, next)).rejects.toThrow('cursor_changed');
});

test('an unchanged result list survives indexing progress and model fallback between pages', async () => {
  const fake = model();
  let offline = false;
  const { docs, page } = fixture({
    ...fake,
    async embed(texts) {
      if (offline) throw new Error('offline');
      return fake.embed(texts);
    },
  });
  page(query, '');
  const other = page(query + '？', '');
  page('无关记录', Array.from({ length: 100 }, (_, i) => '合成记录 ' + i).join('\n\n'));
  const request = { ...hybrid, limit: 1 };
  const first = await docs.discovery.run(owner, request);
  expect(first).toMatchObject({ semantic: 'partial', total: 2, next: expect.any(String) });
  const next = { ...request, cursor: first.next };
  expect(await docs.discovery.run(owner, request)).toEqual({ ...first, semantic: 'ready' });
  const second = await docs.discovery.run(owner, next);
  expect(second).toMatchObject({ semantic: 'ready', items: [{ id: other.id }], next: null });
  offline = true;
  expect(await docs.discovery.run(owner, next)).toEqual({ ...second, semantic: 'unavailable' });
});

test('a change in semantic ordering invalidates the cursor even if the same items still match', async () => {
  let changed = false;
  const { docs, page } = fixture({
    key: 'changing-query',
    async embed(texts) {
      return texts.map(text => direction(changed && text === query ? evidence : text));
    },
  });
  const first = page('复盘', cause);
  const second = page('记录', evidence);
  const result = await docs.discovery.run(owner, { ...hybrid, limit: 1 });
  expect(result).toMatchObject({ total: 2, items: [{ id: first.id }], next: expect.any(String) });
  changed = true;
  await expect(docs.discovery.run(owner, { ...hybrid, cursor: result.next })).rejects.toThrow('cursor_changed');
  expect(await docs.discovery.run(owner, hybrid)).toMatchObject({ total: 2, items: [{ id: second.id }, { id: first.id }] });
});

test('a malformed passage batch keeps lexical matches and never seeds the next search with invalid vectors', async () => {
  const fake = model();
  const { docs, page, storage } = fixture({
    ...fake,
    async embed(texts) {
      const vectors = await fake.embed(texts);
      if (texts.includes(cause)) vectors[1] = [0, 0];
      return vectors;
    },
  });
  const report = page('复盘', cause);
  expect(await docs.discovery.run(owner, { ...hybrid, query: '运行时' })).toMatchObject({
    semantic: 'unavailable', total: 1, items: [{ id: report.id, field: 'body' }],
  });
  fake.calls.length = 0;
  expect(await new Documents(storage.documents, undefined, fake).discovery.run(owner, hybrid)).toMatchObject({
    semantic: 'ready', total: 1, items: [{ id: report.id, field: 'semantic' }],
  });
  expect(fake.calls).toEqual([[query], ['复盘', cause]]);
});

test('hybrid filtering loads and embeds only the matching metadata heads even without a literal hit', async () => {
  const fake = model();
  const { docs, page, storage } = fixture(fake);
  page('Excluded', evidence);
  const included = docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0,
    title: 'Included', markdown: cause, tags: ['Atlas'], properties: [{ name: 'OS', state: 'unverified' }] });
  const read = vi.spyOn(storage.documents, 'read');
  const request = { ...hybrid, tag: 'ＡＴＬＡＳ', property: { name: 'os', state: 'unverified' } };
  expect(await docs.discovery.run(owner, request)).toMatchObject({
    total: 1, items: [{ id: included.id, field: 'semantic' }],
  });
  expect(read).toHaveBeenCalledTimes(1);
  expect(fake.calls).toEqual([[query], ['Included', cause]]);
});

test('six content batches and a query check live credentials without re-reading all 200 documents', async () => {
  const fake = model();
  const { docs, page, reader, storage } = fixture(fake);
  const root = page('Atlas', 'Overview');
  for (let i = 1; i < 200; i++) page('Atlas ' + i, 'Case ' + i, root.id);
  const { actor } = reader(root.id);
  const auth = vi.spyOn(actor, 'authorize');
  const read = vi.spyOn(storage.documents, 'read');
  const candidates = vi.spyOn(storage.documents.searchIndex, 'candidates');
  const request = { query: 'Atlas', mode: 'hybrid', limit: 1 };
  const first = await docs.discovery.run(actor, request);
  expect(first).toMatchObject({ total: 200, semantic: 'partial', next: expect.any(String) });
  expect(fake.calls).toHaveLength(7);
  expect(auth.mock.calls.length).toBeGreaterThanOrEqual(2 * fake.calls.length);
  expect(candidates).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(200);
  await docs.discovery.run(actor, { ...request, cursor: first.next });
  expect(candidates).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledTimes(400);
});

test('concurrent changes recheck the relevant view without invalidating unrelated searches', async () => {
  const provider = paused(1);
  const { docs, page, reader, storage } = fixture(provider);
  const report = page('Report', cause);
  const { actor } = reader(report.id);
  const candidates = vi.spyOn(storage.documents.searchIndex, 'candidates');
  const pending = docs.discovery.run(actor, hybrid);
  await provider.started;
  page('Private', 'Hidden content');
  provider.release();
  expect(await pending).toMatchObject({ total: 1, items: [{ id: report.id }] });
  expect(candidates).toHaveBeenCalledTimes(2);
  expect(provider.calls.flat()).not.toContain('Hidden content');
});

test('a move during embedding invalidates a scoped query before another batch', async () => {
  const provider = paused(1);
  const { docs, page } = fixture(provider);
  const root = page('Atlas', '');
  const child = page('Report', cause, root.id);
  const pending = docs.discovery.run(owner, { ...hybrid, rootId: root.id });
  await provider.started;
  const { treeVersion, baseVersion, previewToken } = docs.tree.preview(owner, child.id, { parentId: null });
  docs.tree.apply(owner, child.id, 'move', {
    treeVersion, baseVersion, previewToken, parentId: null, acceptExpansion: false, requestId: randomUUID(),
  });
  provider.release();
  await expect(pending).rejects.toThrow('cursor_changed');
  expect(provider.calls).toEqual([[query]]);
});

test('a revoked agent cannot send the next batch or retry the search', async () => {
  const provider = paused(1);
  const { docs, page, reader, agents } = fixture(provider);
  const { actor, id } = reader(page('复盘', cause).id);
  const pending = docs.discovery.run(actor, hybrid);
  await provider.started;
  agents.revoke(owner, id);
  provider.release();
  await expect(pending).rejects.toThrow('unauthorized');
  await expect(docs.discovery.run(actor, hybrid)).rejects.toThrow('unauthorized');
  expect(provider.calls).toEqual([[query]]);
});

test.each(['document', 'source'])('revoking %s access while embedding invalidates the view before caching', async kind => {
  const provider = paused(2);
  const { storage, docs, page, source, reader, permission, grant } = fixture(provider);
  const report = page('复盘', cause);
  const paper = source('资料', evidence);
  const { actor, id } = reader(report.id);
  grant(paper.id, id, 'read');
  const save = vi.spyOn(storage.documents.searchIndex, 'remember');
  const pending = docs.discovery.run(actor, hybrid);
  await provider.started;
  if (kind === 'document') permission(report.id, id, 'none');
  else grant(paper.id, id, 'none');
  provider.release();
  await expect(pending).rejects.toThrow('cursor_changed');
  expect(save).not.toHaveBeenCalled();
  provider.calls.length = 0;
  expect(await docs.discovery.run(actor, hybrid)).toMatchObject({
    total: 1, items: [{ id: kind === 'document' ? paper.id : report.id }],
  });
  expect(provider.calls.flat()).not.toContain(kind === 'document' ? cause : evidence);
});

test('an old batch finishing after a new revision cannot overwrite the current result or populate stale vectors', async () => {
  const provider = paused(2);
  const { docs, page } = fixture(provider);
  const report = page('复盘', cause);
  const pending = docs.discovery.run(owner, hybrid);
  await provider.started;
  docs.write(owner, report.id, { requestId: randomUUID(), baseVersion: 1, markdown: evidence });
  const current = await docs.discovery.run(owner, hybrid);
  expect(current.items).toMatchObject([{ id: report.id, version: 2, snippet: evidence }]);
  provider.release();
  await expect(pending).rejects.toThrow('cursor_changed');
  expect(await docs.discovery.run(owner, hybrid)).toEqual(current);
  docs.restore(owner, report.id, { requestId: randomUUID(), baseVersion: 2, sourceVersion: 1 });
  provider.calls.length = 0;
  expect(await docs.discovery.run(owner, hybrid)).toMatchObject({ items: [{ version: 3, snippet: cause }] });
  expect(provider.calls).toEqual([[query], [cause]]);
});

test('logging out during a Web search discards the pending result before sending any passages', async () => {
  const storage = openMemoryStorage();
  const provider = paused(1);
  const app = buildApp({ storage, embedding: provider });
  onTestFinished(() => app.close());
  const auth = new OwnerAuth(storage.auth);
  const login = await auth.authenticate('setup', { username: 'Tester', password: randomUUID(), code: auth.issueCode('setup') });
  if (typeof login === 'string') throw new Error('Owner setup failed');
  new Documents(storage.documents).write(storage.auth.owner()!.id, null, {
    requestId: randomUUID(), title: '复盘', markdown: cause, baseVersion: 0,
  });
  const host = '127.0.0.1:8787';
  const headers = { host, origin: 'http://' + host, cookie: 'prism_test_session=' + login.token, 'x-prism-request': 'web' };
  const pending = app.inject({ method: 'POST', url: '/api/v1/search', payload: hybrid, headers });
  await provider.started;
  const logout = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers });
  provider.release();
  expect(logout.statusCode).toBe(200);
  const result = await pending;
  expect(result.statusCode).toBe(401);
  expect(result.json()).toEqual({ error: 'unauthorized' });
  expect(provider.calls).toEqual([[query]]);
});
