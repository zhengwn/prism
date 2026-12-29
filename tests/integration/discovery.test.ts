import { createHash, randomUUID } from 'node:crypto';
import { expect, onTestFinished, test, vi } from 'vitest';
import { Agents, Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';
import { buildApp } from '../../apps/server/src/app.js';

async function fixture() {
  const storage = openMemoryStorage();
  const app = buildApp({ storage });
  onTestFinished(() => app.close());
  const auth = new OwnerAuth(storage.auth);
  const login = await auth.authenticate('setup', { code: auth.issueCode('setup'), username: 'tester', password: randomUUID() });
  if (typeof login === 'string') throw new Error('Fixture setup failed');
  const owner = storage.auth.owner()!.id;
  const agents = new Agents(storage.agents);
  const docs = new Documents(storage.documents);
  const add = (title: string, parentId?: string, markdown = '', metadata = {}) =>
    docs.write(owner, null, { parentId, title, markdown, ...metadata, requestId: randomUUID(), baseVersion: 0 });
  const project = add('隐藏的祖先');
  const root = add('Atlas', project.id);
  const privatePage = add('私有主题', project.id, '隐藏的正文');
  const key = agents.create(owner, { rootId: root.id, name: 'B', access: 'read' });
  const actor = agents.authenticate(key.apiKey);
  const query = (input: object) => docs.discovery.run(actor, input);
  const host = '127.0.0.1:8787';
  const headers = { host, origin: 'http://' + host, cookie: 'prism_test_session=' + login.token, 'x-prism-request': 'web' };
  const post = (payload: object, extra = {}) => app.inject({ url: '/api/v1/search', method: 'POST', headers: { ...headers, ...extra }, payload });
  return { storage, owner, docs, actor, agents, key, add, query, post, root, project, privatePage };
}

test('single-character, mixed-script and punctuation searches use visible fields and stable locations', async () => {
  const { add, query, root, project, privatePage, post } = await fixture();
  const page = add('复盘', root.id, '## 现象\n\n🧭用ＡＩ编程整理知识库，C++ 工具 tools/list。\n\n[保密](#doc/' + privatePage.id + ')',
    { tags: ['Desktop'], properties: [{ name: '环境', state: 'value', value: 'macOS 26' }] });
  add('复盘', privatePage.id, '知识库桌面端');
  for (const phrase of ['识', '知识', '知识库', 'AI编程', 'tools/list', '🧭', 'C++', '复盘 26 desktop', 'macOS 知识库']) {
    const found = await query({ query: phrase });
    expect(found.total, phrase).toBe(1);
    expect(found.items[0]).toMatchObject({ id: page.id, path: [{ id: root.id, title: 'Atlas' }] });
    expect(JSON.stringify(found)).not.toContain(privatePage.id);
    expect(JSON.stringify(found)).not.toContain(project.id);
  }
  expect((await query({ query: '知识' })).items[0]?.anchorId).toBeTruthy();
  for (const phrase of ['C#', 'tools-list', '私有主题', privatePage.id, '" OR *']) {
    expect((await query({ query: phrase })).total, phrase).toBe(0);
  }
  add('前缀', root.id, '㍿'.repeat(600) + '🧭定位测试' + '尾'.repeat(320));
  const excerpt = (await query({ query: '定位测试' })).items[0]!.snippet;
  expect(excerpt).toContain('🧭定位测试');
  expect(excerpt).not.toMatch(/\p{Cs}/u);
  await expect(query({ rootId: project.id })).rejects.toThrow('missing');
  expect((await post({ query: '知识库' })).json().total).toBe(2);
  expect((await post({}, { cookie: '' })).statusCode).toBe(401);
  expect((await post({}, { origin: 'https://example.invalid' })).statusCode).toBe(403);
  expect((await post({}, { 'x-prism-request': '' })).statusCode).toBe(403);
  expect((await post({ query: '知识' })).headers['cache-control']).toContain('no-store');
});

test('multi-term snippets and read-back prefer a complete phrase, then the paragraph covering the most terms', async () => {
  const { add, query, root, docs, actor } = await fixture();
  const exact = 'Atlas overview. ' + '引'.repeat(300) + 'Ａｔｌａｓ launch is postponed.';
  const report = add('Atlas', root.id, 'Atlas overview.\r\n\r\nAtlas next launch.\r\n\r\n' + exact);
  const covered = add('复盘', root.id, 'Atlas overview.\n\nThe next launch of Atlas.');
  const code = add('记录', root.id, 'Atlas overview.\n\n```\nAtlas launch\n```');
  const found = await query({ query: 'Atlas launch' });
  expect(found.total).toBe(3);
  for (const [id, paragraph, phrase] of [
    [report.id, exact, 'Ａｔｌａｓ launch'],
    [covered.id, 'The next launch of Atlas.', 'launch of Atlas'],
  ] as const) {
    const hit = found.items.find(item => item.id === id)!;
    expect(hit.snippet).toContain(phrase);
    expect(hit.anchorId).toBeDefined();
    expect(docs.read(actor, id, hit.anchorId, hit.version).markdown).toBe(paragraph);
  }
  const unanchored = found.items.find(item => item.id === code.id)!;
  expect(unanchored.snippet).toContain('Atlas launch');
  expect(unanchored.anchorId).toBeUndefined();
});

test('headings and code covering more terms keep their own snippet without an unrelated paragraph anchor', async () => {
  const { add, root, query, docs, actor } = await fixture();
  const heading = add('标题', root.id, '# Atlas next launch\n\nlaunch overview.');
  const code = add('代码', root.id, 'launch overview.\r\n\r\n```\r\nAtlas next launch\r\n```');
  const found = await query({ query: 'Atlas launch' });
  for (const page of [heading, code]) {
    const hit = found.items.find(item => item.id === page.id)!;
    expect(hit.snippet).toContain('Atlas next launch');
    expect(hit.anchorId).toBeUndefined();
    expect(docs.read(actor, hit.id, hit.anchorId, hit.version).markdown).toBe(page.markdown);
  }
});

test('words scattered across paragraphs or beyond a snippet do not outrank a better title or tag', async () => {
  const { add, root, query } = await fixture();
  const split = 'Atlas\n\nlaunch\n\n2026';
  const title = add('Atlas launch', root.id, split);
  const tag = add('标签', root.id, split, { tags: ['Atlas launch'] });
  const long = add('长段落', root.id, split.replaceAll('\n\n', '甲'.repeat(300)), { tags: ['Atlas launch'] });
  const found = await query({ query: 'Atlas launch 2026' });
  expect(found.items[0]?.id).toBe(title.id);
  for (const [page, field] of [[title, 'title'], [tag, 'tag'], [long, 'tag']] as const) {
    const hit = found.items.find(item => item.id === page.id)!;
    expect(hit).toMatchObject({ field, snippet: 'Atlas launch' });
    expect(hit.anchorId).toBeUndefined();
  }
});

test('long paragraphs show nearby terms even after earlier isolated hits and expanding Unicode', async () => {
  const { add, root, query, docs, actor } = await fixture();
  const text = 'Atlas ' + '㍿🧭'.repeat(320) + 'launch of Ａｔｌａｓ' + '尾'.repeat(300);
  const page = add('Atlas', root.id, text);
  const hit = (await query({ query: 'Atlas launch' })).items[0]!;
  expect(hit.snippet).toContain('launch of Ａｔｌａｓ');
  expect(hit.snippet).not.toMatch(/\p{Cs}/u);
  expect(Array.from(hit.snippet).length).toBeLessThanOrEqual(251);
  expect(hit.anchorId).toBeDefined();
  expect(docs.read(actor, page.id, hit.anchorId, hit.version).markdown).toBe(text);
});

test('a match longer than the displayed excerpt still leads to its own paragraph', async () => {
  const { add, root, query, docs, actor } = await fixture();
  const phrase = '㍿'.repeat(63);
  const paragraph = '🧭'.repeat(300) + phrase.normalize('NFKC');
  const page = add('记录', root.id, '无关段落\n\n' + paragraph + '\n\nAtlas');
  const hit = (await query({ query: phrase })).items[0]!;
  expect(hit.snippet).toContain('株式会社');
  expect(hit.anchorId).toBeDefined();
  expect(docs.read(actor, page.id, hit.anchorId, hit.version).markdown).toBe(paragraph);
  const complete = (await query({ query: phrase + ' Atlas' })).items[0]!;
  expect(complete.snippet).toBe('Atlas');
});

test('dense overlapping matches count distinct words without normalizing each candidate window', async () => {
  const { add, root, query } = await fixture();
  const words = [...'abcdefghijklmnopqrstuvwxyz'];
  const spaced = words.map(word => word.padEnd(10, ' ')).join('').repeat(64);
  const cluster = words.join('.');
  add('记录', root.id, '🧭' + spaced + '🧭'.repeat(300) + cluster);
  // Every 250-point window in the repeated text contains only 25 of the 26 words.
  const normalize = vi.spyOn(String.prototype, 'normalize');
  try {
    const hit = (await query({ query: words.join(' ') })).items[0]!;
    expect(hit.snippet).toContain(cluster);
    expect(hit.snippet).not.toMatch(/\p{Cs}/u);
    expect(Array.from(hit.snippet)).toHaveLength(251);
    expect(normalize.mock.calls.length).toBeLessThan(100);
  } finally {
    normalize.mockRestore();
  }
});

test('filter-only hits show the requested property even when tags and other properties share its text', async () => {
  const { add, root, owner, docs } = await fixture();
  const properties = [
    { name: '别名', state: 'value', value: 'OS' },
    { name: '测试机', state: 'value', value: 'LINUX' },
    { name: 'ＯＳ', state: 'value', value: 'Linux' },
    { name: '网络', state: 'unverified' },
  ];
  const tagged = add('带标签', root.id, '', { properties, tags: ['OS', 'linux', '网络'] });
  add('仅属性', root.id, '', { properties });
  add('仅标签', root.id, '', { tags: ['OS', 'linux', '网络'] });
  const search = (input: object) => docs.discovery.run(owner, input);
  for (const [property, snippet] of [
    [{ name: 'os' }, 'ＯＳ'],
    [{ name: 'os', value: 'linux' }, 'Linux'],
    [{ name: '网络', state: 'unverified' }, '网络'],
  ] as const) {
    const result = await search({ property });
    expect(result.total).toBe(2);
    for (const hit of result.items) expect(hit).toMatchObject({ field: 'property', snippet });
  }
  expect(await search({ tag: 'LINUX', property: { name: 'os', value: 'linux' } }))
    .toMatchObject({ total: 1, items: [{ id: tagged.id, field: 'property', snippet: 'Linux' }] });
  for (const hit of (await search({ tag: 'LINUX' })).items) expect(hit).toMatchObject({ field: 'tag', snippet: 'linux' });
});

test('explicit property states differ from missing fields, and tags do not stand in for a property', async () => {
  const { add, root, query } = await fixture();
  add('未记录', root.id, '', { tags: ['Windows'] });
  for (const state of ['unset', 'unverified', 'not_applicable', 'value']) {
    add(state, root.id, '', { tags: ['test'], properties: [{ name: 'Windows', state, ...(state === 'value' && { value: 'Passed' }) }] });
  }
  for (const state of ['unset', 'unverified', 'not_applicable', 'value']) {
    const result = await query({ tag: 'TEST', property: { name: 'windows', state } });
    expect(result.total).toBe(1);
    expect(result.items[0]).toMatchObject({ title: state, field: 'property' });
  }
  expect((await query({ property: { name: 'Windows' } })).total).toBe(4);
  expect((await query({ property: { name: 'Windows', value: 'passed' } })).items[0]?.title).toBe('value');
  expect((await query({ property: { name: 'Windows', value: 'pass' } })).total).toBe(0);
  expect((await query({ tag: 'windows' })).items[0]?.title).toBe('未记录');
  for (const input of [{ owner: 'fake' }, { query: 'a'.repeat(201) }, { query: ['fake'] }, { mode: 'online' },
    { cursor: 'bogus' }, { limit: 0 }, { kind: 'source', rootId: root.id }, { property: { name: 'Windows', state: 'unset', value: 'unknown' } },
    { property: { name: 'foo', match: '*' } }, { related: { kind: 'unknown', id: 'x' } }]) {
    await expect(query(input)).rejects.toThrow('invalid');
  }
});

test('hidden additions do not change rank, counts, snippets or cursors, visible edits and revocations invalidate old cursors', async () => {
  const { add, root, privatePage, docs, owner, query, key, agents } = await fixture();
  const page = add('Atlas 复盘', root.id, 'Atlas');
  const first = await query({ query: 'Atlas', limit: 1 });
  expect(first.total).toBe(2);
  expect(first.items[0]?.id).toBe(root.id);
  expect(first.next).toBeTruthy();
  for (let i = 0; i < 12; i++) add('Atlas', privatePage.id, 'Atlas '.repeat(i + 1));
  docs.sources.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title: 'Atlas', text: 'Atlas' });
  expect(await query({ query: 'Atlas', limit: 1 })).toEqual(first);
  const cursor = first.next;
  expect((await query({ query: 'Atlas', cursor })).items[0]?.id).toBe(page.id);
  await expect(query({ query: '复盘', cursor })).rejects.toThrow('cursor_changed');
  docs.write(owner, page.id, { requestId: randomUUID(), baseVersion: 1, markdown: '新版本' });
  await expect(query({ query: 'Atlas', cursor })).rejects.toThrow('cursor_changed');
  const next = await query({ query: 'Atlas', limit: 1 });
  const { baseVersion, treeVersion } = docs.tree.permissions(owner, page.id);
  docs.tree.apply(owner, page.id, 'permissions', { baseVersion, treeVersion, requestId: randomUUID(), agentId: key.connection.id, setting: 'none' });
  await expect(query({ query: 'Atlas', cursor: next.next })).rejects.toThrow('cursor_changed');
  expect((await query({ query: 'Atlas' })).total).toBe(1);
  agents.revoke(owner, key.connection.id);
  await expect(query({})).rejects.toThrow('unauthorized');
});

test('filtering by relationships checks both ends of document links, source links and surviving pinned citations', async () => {
  const { add, root, privatePage, query, docs, owner, key } = await fixture();
  const dest = add('目标', root.id);
  const origin = add('引文', root.id, '[目标](#doc/' + dest.id + ') [隐藏](#doc/' + privatePage.id + ')');
  const incoming = add('上游', root.id, '[引用](#doc/' + origin.id + ')');
  add('私有上游', privatePage.id, '[引用](#doc/' + origin.id + ')');
  const { id } = docs.sources.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title: '论文', text: '旧结论',
    documentId: origin.id, documentVersion: 1, author: '张三' });
  const related = { kind: 'document', id: origin.id };
  const source = { kind: 'source', id };
  expect((await query({ related })).items.map(item => item.id).sort()).toEqual([dest.id, incoming.id, id].sort());
  expect((await query({ kind: 'source', query: '张三' })).items[0]).toMatchObject({ id, field: 'origin' });
  await expect(query({ related: { kind: 'document', id: privatePage.id } })).rejects.toThrow('missing');
  docs.write(owner, origin.id, { requestId: randomUUID(), baseVersion: 1, citation: { sourceId: id, snapshot: 1, locator: 'p. 12' } });
  const { sourceVersion } = docs.sources.linked(owner, origin.id);
  docs.sources.associate(owner, origin.id, { requestId: randomUUID(), sourceVersion, baseVersion: 2, sourceId: id, linked: false });
  docs.sources.write(owner, id, { requestId: randomUUID(), baseVersion: 1, title: '论文', text: '新结论' });
  expect((await query({ related: source })).items.map(item => item.id)).toEqual([origin.id]);
  expect((await query({ related, kind: 'source' })).items[0]?.version).toBe(2);
  expect((await query({ query: '旧结论' })).total).toBe(0);
  expect((await query({ query: '新结论' })).total).toBe(1);
  docs.sources.grant(owner, id, { requestId: randomUUID(), baseVersion: 2, access: 'none', agentId: key.connection.id,
    sourceVersion: docs.sources.permissions(owner, id).sourceVersion });
  await expect(query({ related: source })).rejects.toThrow('missing');
  expect((await query({ related })).total).toBe(2);
  expect((await query({ query: '新结论' })).total).toBe(0);
});

test('metadata is filtered before reading bodies, with normalized values and masked internal routes', async () => {
  const { add, root, privatePage, query, storage, owner, docs } = await fixture();
  const selected = add('记录', root.id, 'check', {
    tags: ['Ｃafé', '#doc/' + privatePage.id], properties: [{ name: 'ＯＳ', state: 'value', value: 'Linux' }],
  });
  add('其他', root.id, 'check', { tags: ['Café'], properties: [{ name: 'OS', state: 'unset' }] });
  const read = vi.spyOn(storage.documents, 'read');
  const anchors = vi.spyOn(storage.documents.references, 'anchors');
  const metadata = vi.spyOn(storage.documents.searchIndex, 'metadata');
  const filters = { tag: 'CAFE\u0301', property: { name: 'os', value: 'linux' } };
  expect(await query(filters)).toMatchObject({ total: 1, items: [{ id: selected.id, field: 'property', snippet: 'Linux' }] });
  expect(metadata).toHaveBeenCalledTimes(1);
  expect(metadata.mock.calls[0]![1]).not.toContain(privatePage.id);
  expect((await query({ tag: '#doc/' + privatePage.id })).total).toBe(0);
  expect(await query({ tag: '#unavailable' })).toMatchObject({ items: [{ id: selected.id, snippet: '#unavailable' }] });
  expect((await docs.discovery.run(owner, { tag: 'unknown' })).total).toBe(0);
  expect(read).not.toHaveBeenCalled();
  expect(anchors).not.toHaveBeenCalled();
  expect((await query({ ...filters, query: 'check' })).total).toBe(1);
  expect(read).toHaveBeenCalledExactlyOnceWith(storage.documents.library(owner), selected.id);
  expect(anchors).toHaveBeenCalledTimes(1);
});

test('source-only searches skip the tree and verify independent grants before serving continuations', async () => {
  const { query, root, storage, docs, owner, key } = await fixture();
  for (const text of ['A', 'B']) docs.sources.write(owner, null, {
    title: '资料', text, requestId: randomUUID(), baseVersion: 0, documentId: root.id, documentVersion: root.version,
  });
  const tree = vi.spyOn(storage.documents.tree, 'topology');
  const snapshot = vi.spyOn(storage.documents.tree, 'snapshot');
  const summaries = vi.spyOn(storage.documents, 'summaries');
  const read = vi.spyOn(storage.documents.sources, 'get');
  const request = { kind: 'source', query: '资料', limit: 1 };
  const first = await query(request);
  const more = { ...request, cursor: first.next };
  const second = await query(more);
  expect(first.total).toBe(2);
  expect(second.items[0]!.id).not.toBe(first.items[0]!.id);
  expect(read).toHaveBeenCalledTimes(2);
  await expect(docs.discovery.run(owner, more)).rejects.toThrow('cursor_changed');
  expect(tree).not.toHaveBeenCalled();
  expect(snapshot).not.toHaveBeenCalled();
  expect(summaries).not.toHaveBeenCalled();
  const id = second.items[0]!.id;
  docs.sources.grant(owner, id, { requestId: randomUUID(), baseVersion: 1, agentId: key.connection.id,
    sourceVersion: docs.sources.permissions(owner, id).sourceVersion, access: 'none' });
  await expect(query(more)).rejects.toThrow('cursor_changed');
});

test('a rolled-back read cannot cache a continuation for a later commit with the same generation', async () => {
  const { storage, docs, owner, add } = await fixture();
  const store = storage.documents;
  const library = store.library(owner)!;
  const query = { query: 'receipt', limit: 1 };
  const pages = [add('receipt one'), add('receipt two')].sort((a, b) => a.id.localeCompare(b.id, 'en'));
  const last = pages[1]!;
  const edit = (title: string) => {
    store.append(library, { ...last, title, version: 2 }, 'pending', 'sample', owner, null);
    store.references.index(library, last.id, 2);
  };
  let pending!: ReturnType<typeof docs.discovery.run>;
  expect(() => store.transaction(() => {
    edit('receipt uncommitted');
    pending = docs.discovery.run(owner, query);
    throw new Error('cancel');
  })).toThrow('cancel');
  const rejected = await pending;
  expect(rejected.next).toBeTruthy();
  store.transaction(() => edit('receipt committed'));
  await expect(docs.discovery.run(owner, { ...query, cursor: rejected.next })).rejects.toThrow('cursor_changed');
  const current = await docs.discovery.run(owner, query);
  expect(await docs.discovery.run(owner, { ...query, cursor: current.next })).toMatchObject({
    items: [{ id: last.id, title: 'receipt committed' }],
  });
});

test('deep results reuse ancestors and preserve the original full-view cursor bytes', async () => {
  const { storage, docs, owner } = await fixture();
  const store = storage.documents;
  const library = store.library(owner)!;
  const ancestors: { id: string; title: string }[] = [];
  const expected = Array.from({ length: 128 }, (_, i) => {
    const id = 'chain' + String(i).padStart(3, '0');
    const title = 'Nested 深层';
    store.transaction(() => {
      store.append(library, { id, parentId: ancestors.at(-1)?.id ?? null, version: 1, title,
        markdown: '', createdAt: 1, updatedAt: 1, authorId: owner }, id, 'sample', owner, null);
    });
    const path = [...ancestors];
    ancestors.push({ id, title });
    return { kind: 'document', id, title, version: 1, path, field: 'title', snippet: title };
  });
  const criteria = { mode: 'text', query: 'Nested', terms: ['nested'] };
  const digest = createHash('sha256').update(JSON.stringify([criteria, library, 'owner', expected])).digest('base64url');
  const reads = vi.spyOn(store, 'ancestors');
  const first = await docs.discovery.run(owner, { query: 'Nested', limit: 10 });
  expect(first.next).toBe('10_' + digest);
  expect(reads.mock.calls.length).toBeLessThanOrEqual(1);
  const last = await docs.discovery.run(owner, { query: 'Nested', cursor: '120_' + digest });
  expect(last.items).toEqual(expected.slice(120));
});

test('broad owner searches stream visible fields, keep ordered IDs and reconstruct only the next page', async () => {
  const { add, root, storage, owner, docs, query, agents, key } = await fixture();
  let parent = root.id;
  for (let i = 0; i < 6; i++) parent = add('层'.repeat(190) + i, parent).id;
  const markdown = '## 记录\n\n离线' + '文'.repeat(210);
  const reports = Array.from({ length: 280 }, (_, i) => add('Report ' + i, parent, markdown, { tags: ['测试'] }));
  const select = (cursor?: string) => docs.discovery.run(owner, { query: '离线', limit: 10, cursor });
  const read = vi.spyOn(storage.documents, 'read');
  const ancestors = vi.spyOn(storage.documents, 'ancestors');
  const candidates = vi.spyOn(storage.documents.searchIndex, 'candidates');
  const bodies = vi.spyOn(storage.documents.searchIndex, 'bodies');
  const first = await select();
  expect(first.total).toBe(reports.length);
  expect(first.items[0]!.anchorId).toBeTruthy();
  expect(first.items[0]!.path).toHaveLength(8);
  expect(ancestors).toHaveBeenCalledTimes(1);
  expect(bodies).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  const ordered = reports.map(item => item.id).sort((a, b) => a.localeCompare(b, 'en'));
  const second = await select(first.next!);
  expect(second.items.map(item => item.id)).toEqual(ordered.slice(10, 20));
  expect(candidates).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(10);
  expect(second).toEqual(await new Documents(storage.documents).discovery.run(owner,
    { query: '离线', limit: 10, cursor: first.next }));
  await expect(query({ query: '离线', cursor: first.next })).rejects.toThrow('cursor_changed');
  const agentPage = await query({ query: '离线', limit: 10 });
  const calls = candidates.mock.calls.length;
  const continuation = { query: '离线', limit: 10, cursor: agentPage.next };
  const more = await query(continuation);
  expect(more.items.map(item => item.id)).toEqual(ordered.slice(10, 20));
  expect(more.items[0]!.path).toHaveLength(7);
  expect(candidates).toHaveBeenCalledTimes(calls);
  agents.revoke(owner, key.connection.id);
  await expect(query(continuation)).rejects.toThrow('unauthorized');
  docs.write(owner, parent, { requestId: randomUUID(), baseVersion: 1, title: '更名' });
  await expect(select(first.next!)).rejects.toThrow('cursor_changed');
});

test('an owner result window joins only requested paths and keeps the same anchors as a scoped search', async () => {
  const { add, root, storage, owner, docs } = await fixture();
  for (let i = 0; i < 72; i++) add('记录 ' + i, root.id, '# 概况\n\nＯＳ 系统 ' + i, { tags: ['测试'] });
  const tree = vi.spyOn(storage.documents.tree, 'snapshot');
  const allSources = vi.spyOn(storage.documents.searchIndex, 'sourceIds');
  const run = (rootId?: string) => docs.discovery.run(owner, { query: 'os', tag: '测试', rootId, limit: 50 });
  const all = await run();
  expect(all.total).toBe(72);
  expect(tree).not.toHaveBeenCalled();
  expect(allSources).not.toHaveBeenCalled();
  expect(all.items).toEqual((await run(root.id)).items);
});

test('text continuations check the live scope but do not reload unchanged Markdown, anchors or rankings', async () => {
  const { add, root, storage, query, actor, agents, key, owner } = await fixture();
  for (let i = 0; i < 60; i++) add('Report ' + i, root.id, '本文包括结果 ' + i);
  const read = vi.spyOn(storage.documents, 'read');
  const anchors = vi.spyOn(storage.documents.references, 'anchors');
  const candidates = vi.spyOn(storage.documents.searchIndex, 'candidates');
  const auth = vi.spyOn(actor, 'authorize');
  const tree = vi.spyOn(storage.documents.tree, 'topology');
  const first = await query({ query: '结果', limit: 10 });
  expect(first.total).toBe(60);
  const next = { query: '结果', limit: 5, cursor: first.next };
  const second = await query(next);
  expect(second.items).toHaveLength(5);
  second.items[0]!.snippet = 'edited';
  expect((await query(next)).items[0]!.snippet).toContain('结果');
  expect(read).toHaveBeenCalledTimes(60);
  expect(anchors).toHaveBeenCalledTimes(60);
  expect(candidates).toHaveBeenCalledTimes(1);
  expect(auth).toHaveBeenCalledTimes(3);
  expect(tree).toHaveBeenCalledTimes(3);
  // Other searches can evict a cached ranking without invalidating the cursor.
  for (const text of ['Report', '本文', '包括', '结果 1']) await query({ query: text, limit: 1 });
  read.mockClear();
  expect((await query(next)).items[0]!.id).toBe(second.items[0]!.id);
  expect(read).toHaveBeenCalledTimes(60);
  agents.revoke(owner, key.connection.id);
  await expect(query(next)).rejects.toThrow('unauthorized');
});
