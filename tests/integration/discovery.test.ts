import { randomUUID } from 'node:crypto';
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
