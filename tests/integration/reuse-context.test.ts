import { randomUUID } from 'node:crypto';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { Citation, SearchRequest } from '../../packages/contracts/src/index.js';
import { Agents, createLibrary, type EmbeddingProvider } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const owner = 'owner';
const stamp = (baseVersion = 0) => ({ requestId: randomUUID(), baseVersion });
const length = (text: string) => Array.from(text).length;

function setup(embedding?: EmbeddingProvider) {
  const storage = openMemoryStorage();
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const store = storage.documents;
  const library = createLibrary(store, { embedding });
  onTestFinished(() => { library.attachments.close(); storage.close(); });
  const { commands, sources, discovery } = library;
  const hidden = commands.write(owner, null, { ...stamp(), title: '内部项目' });
  const root = commands.write(owner, null, { ...stamp(), title: '交付', parentId: hidden.id });
  const agents = new Agents(storage.agents);
  const { apiKey, connection } = agents.create(owner, { name: 'Reader', rootId: root.id });
  const reader = agents.authenticate(apiKey);
  const add = (title: string, markdown: string, citation?: Citation) =>
    commands.write(owner, null, { ...stamp(), title, markdown, parentId: root.id, citation });
  const collect = (title: string, text: string, visible = true) => sources.write(owner, null, {
    ...stamp(), title, text, ...(visible && { documentId: root.id, documentVersion: root.version }),
  });
  function revoke(id: string) {
    const { baseVersion, sourceVersion } = sources.permissions(owner, id);
    sources.grant(owner, id, { ...stamp(baseVersion), sourceVersion, agentId: connection.id, access: 'none' });
  }
  const search = (body: SearchRequest, chars = 8000) => discovery.withContext(reader, body, chars);
  return { library, store, root, hidden, agents, connection, reader, add, collect, revoke, search };
}

test('only independently readable pins consume the two citation slots, even on a document-only query', async () => {
  const { library, root, hidden, add, collect, revoke, search } = setup();
  const secret = collect('内部依据', '不可见摘录', false);
  const a = collect('外场记录', '首次离线启动成功');
  const b = collect('限制', '仅验证首次安装');
  const c = collect('附录', '其他说明');
  const doc = add('交付决定', '只验证了测试机 A。', {
    sourceId: secret.id, snapshot: 1, locator: '内部定位', quote: '不可见摘录',
  });
  const first = { sourceId: a.id, snapshot: 1, locator: '第 1 页', quote: '首次离线启动成功' };
  const second = { sourceId: b.id, snapshot: 1, locator: '第 3 页' };
  library.commands.write(owner, doc.id, { ...stamp(1), citation: first });
  library.commands.write(owner, doc.id, { ...stamp(2), citation: second });
  library.sources.write(owner, a.id, { ...stamp(1), title: '后续记录', text: '替换后的结论' });
  library.reviews.confirm(owner, doc.id, stamp(3));
  const body = { query: doc.title, rootId: root.id, kind: 'document' as const };
  const result = await search(body);
  expect(result).toMatchObject({ total: 1, items: [{
    version: 3, id: doc.id, context: {
      confirmed: true, text: doc.markdown, citationsTruncated: false, citations: [
        { ...first, title: '外场记录', currentVersion: 2 },
        { ...second, title: '限制', currentVersion: 1 },
      ],
    },
  }] });
  for (const marker of [hidden.id, secret.id, '内部依据', '不可见摘录', '内部定位', '后续记录', '替换后的结论']) {
    expect(JSON.stringify(result)).not.toContain(marker);
  }
  const third = { sourceId: c.id, snapshot: 1, locator: '附录' };
  library.commands.write(owner, doc.id, { ...stamp(3), citation: third });
  expect((await search(body)).items[0]?.context).toMatchObject({
    confirmed: false, citationsTruncated: true, citations: [first, second],
  });
  revoke(a.id);
  expect((await search(body)).items[0]?.context).toMatchObject({
    citationsTruncated: false, citations: [second, third],
  });
});

test('shared pinned snapshots are loaded once per result page and only for visible hits', async () => {
  const { store, library, add, collect, search } = setup();
  const source = collect('首次记录', '原始依据');
  const pin = { sourceId: source.id, snapshot: 1, locator: '表一', quote: '原始依据' };
  for (let i = 0; i < 8; i++) add('记录 ' + i, '覆盖范围', pin);
  library.sources.write(owner, source.id, { ...stamp(1), title: '当前记录', text: '本轮结果' });
  const links = vi.spyOn(store.sources, 'documentIds');
  const citations = vi.spyOn(store.sources, 'citations');
  const get = store.sources.get;
  const reads = vi.spyOn(store.sources, 'get').mockImplementation((...args) => {
    expect(store.inTransaction()).toBe(true);
    return get(...args);
  });
  const result = await search({ kind: 'document', query: '覆盖范围', limit: 3 });
  expect(result).toMatchObject({ total: 8, next: expect.any(String) });
  for (const hit of result.items) {
    expect(hit.context).toMatchObject({ citations: [{ ...pin, title: '首次记录', currentVersion: 2 }] });
  }
  expect(citations).toHaveBeenCalledTimes(3);
  expect(reads.mock.calls.filter(([, id, version]) => id === source.id && version === 1)).toHaveLength(1);
  expect(links).not.toHaveBeenCalled();
});

test('a bounded excerpt centers the actual late match and masks routes before clipping or quoting', async () => {
  const { root, hidden, add, collect, search } = setup();
  const route = '#doc/' + hidden.id;
  const source = collect('原文 ' + route, '引文含 ' + route);
  const markdown = '前言\n\n㍿' + '🧪'.repeat(4000) + ' #doc/' + root.id + ' 完成交付测试 ' + route + '。'.repeat(1000);
  const doc = add('收尾工作', markdown, {
    sourceId: source.id, snapshot: 1, locator: '第三节 ' + route, quote: '引文含 ' + route,
  });
  const result = await search({ query: '完成交付测试' }, 120);
  const hit = result.items[0]!;
  expect(hit).toMatchObject({ id: doc.id, version: 1, anchorId: expect.any(String), context: {
    text: expect.stringContaining('完成交付测试'), truncated: true,
    citations: [{ sourceId: source.id, title: '原文 #unavailable', locator: '第三节 #unavailable', quoteOmitted: true }],
  } });
  expect(hit.context!.text).not.toContain(root.id);
  expect(hit.context!.text).not.toMatch(/\p{Cs}/u);
  expect(length(hit.context!.text)).toBeLessThanOrEqual(120);
  expect(JSON.stringify(result)).not.toContain(hidden.id);
  expect(JSON.stringify(hit.context)).not.toContain('"quote":');
});

test('a source hit includes current provenance and the match instead of a fixed prefix', async () => {
  const { library, hidden, collect, search } = setup();
  const source = collect('历史记录', '过时说明');
  const url = 'https://evidence.example.invalid/paper';
  library.sources.write(owner, source.id, {
    ...stamp(1), title: '验证日志', author: '实验室', published: '2026-04-05', url,
    text: '🧪'.repeat(6000) + '㍿ 安装后无法启动。#doc/' + hidden.id + '。'.repeat(2000),
  });
  const result = await search({ kind: 'source', query: '安装完打开不了怎么办' }, 96);
  expect(result).toMatchObject({ total: 1, expanded: true, items: [{
    id: source.id, version: 2, context: { author: '实验室', published: '2026-04-05', originUrl: url,
      text: expect.stringContaining('安装后无法启动'), truncated: true },
  }] });
  const context = result.items[0]!.context!;
  expect(context).not.toHaveProperty('citations');
  expect(length(context.text)).toBeLessThanOrEqual(96);
  expect(context.text).not.toMatch(/\p{Cs}/u);
  expect(JSON.stringify(result)).not.toContain(hidden.id);
});

test('one Unicode budget covers the whole page, and incomplete quotes are explicitly omitted', async () => {
  const { add, collect, search } = setup();
  const quote = '🧪'.repeat(950);
  const pin = { sourceId: collect('原文', quote).id, snapshot: 1, locator: '表格', quote };
  for (let i = 0; i < 5; i++) add('批次 ' + i, '📑'.repeat(200), pin);
  for (const chars of [1, 53, 1024]) {
    const result = await search({ query: '批次', limit: 5 }, chars);
    expect(result.items).toHaveLength(5);
    let used = 0;
    for (const { context } of result.items) {
      if (!context) continue;
      expect(context.text).not.toMatch(/\p{Cs}/u);
      used += length(context.text);
      if ('citations' in context) for (const citation of context.citations) {
        if (citation.quote) {
          expect(citation.quote).toBe(quote);
          used += length(citation.quote);
        } else expect(citation.quoteOmitted).toBe(true);
      }
    }
    expect(used).toBeGreaterThan(0);
    expect(used).toBeLessThanOrEqual(chars);
  }
  const first = await search({ query: '批次', limit: 1 }, 64);
  expect(first.items[0]!.context).toMatchObject({ citations: [{ quoteOmitted: true, sourceId: pin.sourceId }] });
  expect(first.items[0]!.context).not.toHaveProperty('citations.0.quote');
});

test('when only one full quote fits the shared surplus, the higher-ranked hit keeps priority', async () => {
  const { add, collect, search } = setup();
  const query = '校准结果';
  const firstQuote = '🧪'.repeat(61), secondQuote = '证'.repeat(72);
  const first = add(query, query + '：检查🧪', {
    sourceId: collect('甲', firstQuote).id, snapshot: 1, locator: '第一行', quote: firstQuote,
  });
  add(query + '补充', query + '：记录见附录。', {
    sourceId: collect('乙', secondQuote).id, snapshot: 1, locator: '第二行', quote: secondQuote,
  });
  for (const chars of [90, 91, 92]) {
    const result = await search({ query, limit: 2 }, chars);
    expect(result.items).toMatchObject([
      { id: first.id, context: { citations: [{ quote: firstQuote }] } },
      { context: { citations: [{ quoteOmitted: true }] } },
    ]);
  }
});

test('a long first result cannot consume spare space before shorter complete quotes are considered', async () => {
  const { add, search, collect } = setup();
  const query = '资料预算';
  const quote = '完整摘录'.repeat(6);
  const source = collect('原件', quote);
  const first = add(query, '背景'.repeat(400));
  add(query + '例子', '参见原件', { sourceId: source.id, snapshot: 1, locator: '一', quote });
  const result = await search({ query }, 100);
  expect(result.items).toMatchObject([
    { id: first.id, context: { truncated: true } },
    { context: { text: '参见原件', citations: [{ quote }] } },
  ]);
  expect(length(result.items[0]!.context!.text) + length('参见原件') + length(quote)).toBe(100);
});

test('an exact match that fits the entire excerpt takes priority over leading context', async () => {
  const { add, search } = setup();
  const query = '权限变更';
  add('测试', '🧪'.repeat(500) + query + '结束。');
  const hit = (await search({ query }, length(query))).items[0]!;
  expect(hit.context).toMatchObject({ text: query, truncated: true });
});

test('a small quote cannot displace an exact match that fits the entire budget', async () => {
  const { collect, add, search } = setup();
  const quote = '核对';
  const pin = { sourceId: collect('核查', quote).id, snapshot: 1, locator: '第一段', quote };
  const query = '权限变更';
  add('说明', '历史记录'.repeat(50) + query + '结束。', pin);
  const hit = (await search({ query }, length(query))).items[0]!;
  expect(hit.context).toMatchObject({ text: query, citations: [{ quoteOmitted: true }] });
  expect(hit.context).not.toHaveProperty('citations.0.quote');
});

test.each([
  ['日志 轮转', '日志只是前文，隔一段再看日志 轮转的要求', '日志 轮转'],
  ['原文 索引', '原文提到了别的书。下面是原文及索引的对照。', '原文及索引'],
  ['服务配置项怎么办', '复查服务配置项是否齐全', '服务配置项'],
  ['ffi 文档', '㍻ 记录 ﬃ 文档 已核对', 'ﬃ 文档'],
])('a tight excerpt keeps the whole term cluster for %s', async (query, body, expected) => {
  const { add, search } = setup();
  add('说明', '🧪'.repeat(500) + body + '尾'.repeat(120));
  const result = await search({ query }, length(expected));
  expect(result.items[0]?.context).toMatchObject({ text: expected, truncated: true });
});

test('a higher scoring title still gives the matching paragraph from a long document', async () => {
  const { add, search } = setup();
  const query = '实际范围';
  const answer = query + '仅限室内。';
  add(query, '摘要'.repeat(5000) + '\n\n' + answer + '\n\n' + '附录'.repeat(500));
  expect((await search({ query }, 32)).items[0]).toMatchObject({
    field: 'title', context: { text: expect.stringContaining(answer), truncated: true },
  });
});

test('context limits, mode and budget bind cursors, and repeated pages recheck grants and identity', async () => {
  const { agents, connection, root, library, reader, add, collect, revoke, search } = setup();
  const pin = { sourceId: collect('测试原文', '共同摘录').id, snapshot: 1, locator: '附表', quote: '共同摘录' };
  for (let i = 0; i < 7; i++) add('交接报告 ' + i, '实际观察', pin);
  const request = { query: '交接报告', kind: 'document' as const };
  for (const invalid of [0, -1, 8001, 3.5, NaN, Infinity]) await expect(search(request, invalid)).rejects.toThrow('invalid');
  await expect(search({ ...request, limit: 6 })).rejects.toThrow('invalid');
  const first = await search(request);
  const plain = await library.discovery.run(reader, { ...request, limit: 3 });
  expect(first.items).toHaveLength(3);
  expect(first.items.map(item => item.id)).toEqual(plain.items.map(item => item.id));
  expect(plain.items[0]).not.toHaveProperty('context');
  const next = { ...request, cursor: first.next! };
  await expect(search(next, 7999)).rejects.toThrow('cursor_changed');
  await expect(search({ ...request, cursor: plain.next! })).rejects.toThrow('cursor_changed');
  await expect(library.discovery.run(reader, next)).rejects.toThrow('cursor_changed');
  const another = agents.authenticate(agents.create(owner, { name: 'Another', rootId: root.id }).apiKey);
  await expect(library.discovery.withContext(another, next, 8000)).rejects.toThrow('cursor_changed');
  const second = await search(next);
  expect(new Set([...first.items, ...second.items].map(item => item.id)).size).toBe(6);
  expect(second.items[0]!.context).toMatchObject({ confirmed: false, citations: [pin] });
  library.reviews.confirm(owner, second.items[0]!.id, stamp(1));
  expect((await search(next)).items[0]!.context).toMatchObject({ confirmed: true, citations: [pin] });
  revoke(pin.sourceId);
  const refreshed = await search(next);
  expect(refreshed.items.map(item => item.id)).toEqual(second.items.map(item => item.id));
  expect(JSON.stringify(refreshed)).not.toContain(pin.sourceId);
  expect(refreshed.items[0]!.context).toMatchObject({ citationsTruncated: false, citations: [] });
  agents.revoke(owner, connection.id);
  await expect(search(next)).rejects.toThrow('unauthorized');
});

test('context pages refuse a changed document and never substitute an earlier document revision', async () => {
  const { library, add, search } = setup();
  const doc = add('复盘', '早期结论');
  add('复盘附件', '留档');
  const body = { query: '复盘', limit: 1 };
  const first = await search(body);
  expect(first.items[0]).toMatchObject({ id: doc.id, version: 1, context: { text: '早期结论' } });
  library.commands.write(owner, doc.id, { ...stamp(1), markdown: '现行决定' });
  await expect(search({ ...body, cursor: first.next! })).rejects.toThrow('cursor_changed');
  expect((await search(body)).items[0]).toMatchObject({ id: doc.id, version: 2, context: { text: '现行决定' } });
});

test('hybrid retrieval rechecks source access after model waits without embedding citation payloads', async () => {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const sent: string[] = [];
  const { add, collect, revoke, search } = setup({
    key: 'hold',
    async embed(texts) {
      sent.push(...texts);
      enter();
      await waiting;
      return texts.map(() => [1, 0]);
    },
  });
  const pin = { sourceId: collect('旧快照', '受限摘录').id, snapshot: 1, locator: '材料定位', quote: '受限摘录' };
  const doc = add('核对', '交付结论', pin);
  const pending = search({ query: '核对', kind: 'document', mode: 'hybrid' });
  await entered;
  revoke(pin.sourceId);
  release();
  const result = await pending;
  expect(result.items.find(item => item.id === doc.id)?.context).toMatchObject({ citations: [], citationsTruncated: false });
  for (const token of [pin.sourceId, pin.locator, pin.quote, '旧快照']) {
    expect(JSON.stringify([sent, result])).not.toContain(token);
  }
});

test('a result page can cite two snapshots of the same source without mixing titles or quotes', async () => {
  const { add, collect, library, search } = setup();
  const sourceId = collect('首份通知', '周一开馆').id;
  const old = { sourceId, snapshot: 1, locator: '首段', quote: '周一开馆' };
  const doc = add('公告对照', '开放时间调整', old);
  library.sources.write(owner, sourceId, { ...stamp(1), title: '修订通知', text: '周二开馆' });
  const current = { sourceId, snapshot: 2, locator: '首段', quote: '周二开馆' };
  library.commands.write(owner, doc.id, { ...stamp(1), citation: current });
  expect((await search({ query: doc.title })).items[0]!.context).toMatchObject({
    citations: [{ ...old, title: '首份通知', currentVersion: 2 }, { ...current, title: '修订通知', currentVersion: 2 }],
  });
});

test('semantic context tracks the selected source passage when two lines share the same snippet', async () => {
  const query = '查找修订结论';
  const old = '旧结论：测试通过。';
  const correction = '新结论：测试未通过。';
  const { collect, search } = setup({
    key: 'repeated-prefix',
    async embed(inputs) {
      return inputs.map(text => text === query || text.includes(correction) ? [1, 0] : [0, 1]);
    },
  });
  const prefix = '条件相同。'.repeat(54); // Longer than the 250-character search snippet.
  const source = collect('实验记录', prefix + old + '其他记录。'.repeat(60) + '\n' + prefix + correction);
  for (let pass = 0; pass < 2; pass++) {
    const result = await search({ query, kind: 'source', mode: 'hybrid' }, 400);
    expect(result).toMatchObject({ total: 1, semantic: 'ready', items: [{
      id: source.id, field: 'semantic', context: { text: expect.stringContaining(correction), truncated: true },
    }] });
    const text = result.items[0]!.context!.text;
    expect(text).not.toContain(old);
    expect(length(text)).toBeLessThanOrEqual(400);
  }
});

test('an unrelated hidden write immediately after the ranking snapshot cannot invalidate a context page', async () => {
  const { add, hidden, library, search, store } = setup();
  const query = '项目校验';
  add('项目记录', query);
  const expected = await search({ query });
  expect(expected.total).toBe(1);
  const snapshot = store.snapshot;
  let changed = false;
  store.snapshot = <T>(read: () => T) => {
    const result = snapshot(read);
    if (!changed && !store.inTransaction()) {
      changed = true;
      library.commands.write(owner, null, { ...stamp(), parentId: hidden.id, title: query, markdown: '仅所有者可见。' });
    }
    return result;
  };
  expect(await search({ query })).toEqual(expected);
  expect(changed).toBe(true);
});

test.each(['source', 'document'])(
  'a mixed page reuses the current snapshot for the citation and the source hit when %s ranks first', async first => {
    const { add, collect, search, store } = setup();
    const query = '验收范围';
    const quote = query + '仅含样机。';
    const source = collect(first === 'source' ? query : query + '原件', quote + 'x'.repeat(500_000));
    const pin = { sourceId: source.id, snapshot: 1, locator: '首段', quote };
    const doc = add(first === 'document' ? query : query + '说明', '核对报告', pin);
    const reads = vi.spyOn(store.sources, 'get');
    const result = await search({ query }, 128);
    expect(result.items[0]?.kind).toBe(first);
    expect(result.items.find(item => item.id === source.id)?.context?.text).toContain(quote);
    expect(result.items.find(item => item.id === doc.id)?.context).toMatchObject({ citations: [pin] });
    // At most one full read while ranking and one while projecting this page.
    expect(reads.mock.calls.length).toBeLessThanOrEqual(2);
  },
);

test('a locator without a quote needs only the current source header and retains the pinned title after an update', async () => {
  const { add, collect, library, search, store } = setup();
  const source = collect('现场记录', 'x'.repeat(500_000));
  const pin = { sourceId: source.id, snapshot: 1, locator: '第八页' };
  const doc = add('复核说明', '参见记录。', pin);
  const reads = vi.spyOn(store.sources, 'get');
  const request = { query: doc.title, kind: 'document' as const };
  expect((await search(request)).items[0]?.context).toMatchObject({
    citations: [{ ...pin, title: '现场记录', currentVersion: 1 }],
  });
  expect(reads).not.toHaveBeenCalled();
  library.sources.write(owner, source.id, { ...stamp(1), title: '新版记录', text: '更新内容' });
  expect((await search(request)).items[0]?.context).toMatchObject({
    citations: [{ ...pin, title: '现场记录', currentVersion: 2 }],
  });
});
