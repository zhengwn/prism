import { randomUUID } from 'node:crypto';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { PageMetadata, SearchRequest } from '../../packages/contracts/src/index.js';
import { Agents, createLibrary, type EmbeddingProvider } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const owner = 'owner';
const query = '安装启动失败';
const phrase = '安装后启动失败';
const stamp = (baseVersion = 0) => ({ baseVersion, requestId: randomUUID() });

function fixture(embedding?: EmbeddingProvider) {
  const storage = openMemoryStorage();
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const library = createLibrary(storage.documents, { embedding });
  onTestFinished(() => { library.attachments.close(); storage.close(); });
  const agents = new Agents(storage.agents);
  const add = (title: string, markdown = '', parentId: string | null = null, metadata: PageMetadata = {}) =>
    library.commands.write(owner, null, { ...stamp(), title, markdown, parentId, ...metadata });
  const hidden = add('内部项目');
  const root = add('共享项目', '', hidden.id);
  const { apiKey, connection } = agents.create(owner, { name: 'Reader', rootId: root.id, access: 'read' });
  const actor = agents.authenticate(apiKey);
  const search = (options: Partial<SearchRequest> = {}) => library.discovery.run(actor, { query, ...options });
  const source = (title: string, text: string, documentId?: string) => library.sources.write(owner, null, {
    ...stamp(), title, text, ...(documentId && { documentId, documentVersion: 1 }),
  });
  function revokeSource(id: string) {
    const { baseVersion, sourceVersion } = library.sources.permissions(owner, id);
    library.sources.grant(owner, id, { ...stamp(baseVersion), sourceVersion, agentId: connection.id, access: 'none' });
  }
  function revokePage(id: string) {
    const { baseVersion, treeVersion } = library.tree.permissions(owner, id);
    library.tree.apply(owner, id, 'permissions', {
      ...stamp(baseVersion), treeVersion, agentId: connection.id, setting: 'none',
    });
  }
  return { library, agents, connection, actor, add, root, hidden, search, source, revokeSource, revokePage, storage };
}

test('hidden literal hits cannot suppress expansion or change visible ranking, snippets, paths or pagination', async () => {
  const { library, actor, root, hidden, search, add, source } = fixture();
  const secret = source('内部附件', '无关内容');
  const text = phrase + '，见 #doc/' + hidden.id + ' 及 #source/' + secret.id;
  const page = add('检查记录', '前言\n\n' + text, root.id);
  const paper = source('测试报告', phrase + '。', root.id);
  const first = await search({ limit: 1 });
  const next = { limit: 1, cursor: first.next! };
  expect(first).toMatchObject({ expanded: true, semantic: 'off', total: 2, next: expect.any(String) });
  const second = await search(next);
  expect(second).toMatchObject({ expanded: true, total: 2, next: null });
  const hits = [...first.items, ...second.items];
  expect(hits.map(hit => hit.id).sort()).toEqual([page.id, paper.id].sort());
  for (const hit of hits) {
    expect(hit.matchedTerms?.length).toBeGreaterThan(0);
    for (const term of hit.matchedTerms!) expect(hit.snippet).toContain(term);
  }
  const report = hits.find(item => item.id === page.id)!;
  expect(report).toMatchObject({ field: 'body', path: [{ id: root.id, title: root.title }], anchorId: expect.any(String) });
  expect(library.queries.read(actor, page.id, report.anchorId, report.version).markdown).toContain(phrase);
  for (const marker of [hidden.id, hidden.title, secret.id, '内部附件']) expect(JSON.stringify(hits)).not.toContain(marker);
  for (let i = 0; i < 6; i++) add('内部记录' + i, (query + ' ' + phrase).repeat(i + 1), hidden.id);
  source('内部资料', query + '。');
  expect(await search({ limit: 1 })).toEqual(first);
  expect(await search(next)).toEqual(second);
  await expect(library.discovery.run(owner, { query, ...next })).rejects.toThrow('cursor_changed');
});

test('expanded pages recheck independent grants, document access and the live connection on every continuation', async () => {
  const { root, search, add, source, revokeSource, revokePage, agents, connection } = fixture();
  const page = add('记录一', phrase, root.id);
  const next = add('记录二', phrase, root.id);
  const evidence = source('依据', phrase, root.id);
  const first = await search({ limit: 1 });
  expect(first.total).toBe(3);
  revokeSource(evidence.id);
  await expect(search({ cursor: first.next! })).rejects.toThrow('cursor_changed');
  const visible = await search({ limit: 1 });
  expect(visible).toMatchObject({ total: 2, expanded: true, next: expect.any(String) });
  revokePage(page.id);
  await expect(search({ cursor: visible.next! })).rejects.toThrow('cursor_changed');
  expect(await search()).toMatchObject({ total: 1, items: [{ id: next.id }] });
  agents.revoke(owner, connection.id);
  await expect(search({ cursor: visible.next! })).rejects.toThrow('unauthorized');
});

test('literal hits take priority within the filtered scope, including root, kind, tags and exact property values', async () => {
  const { library, root, hidden, add, source, search, actor } = fixture();
  const branch = add('分支', '', root.id);
  const target = add('记录', phrase, branch.id, {
    tags: ['验收'], properties: [{ name: '环境', state: 'value', value: 'Linux' }],
  });
  const linked = source('资料', phrase, root.id);
  const exact = add('汇总', query, root.id, {
    tags: ['验收前'], properties: [{ name: '环境', state: 'value', value: 'Linux beta' }],
  });
  const main = await search();
  expect(main).toMatchObject({ total: 1, items: [{ id: exact.id }] });
  expect(main.expanded).toBeUndefined();
  expect(main.items[0]?.matchedTerms).toBeUndefined();
  for (const filters of [
    { rootId: branch.id }, { tag: '验收' }, { property: { name: '环境', value: 'linux' } },
  ]) {
    for (const who of [owner, actor] as const) {
      expect(await library.discovery.run(who, { query, ...filters }))
        .toMatchObject({ total: 1, expanded: true, items: [{ id: target.id }] });
    }
  }
  expect(await search({ kind: 'source' })).toMatchObject({ expanded: true, total: 1, items: [{ id: linked.id }] });
  expect((await search({ tag: '验' })).total).toBe(0);
  expect((await search({ property: { name: '环境', value: 'lin' } })).total).toBe(0);
  await expect(search({ rootId: hidden.id })).rejects.toThrow('missing');
});

test('only visible relationship endpoints participate in literal and expanded candidates', async () => {
  const { root, hidden, add, source, search, revokeSource } = fixture();
  const record = add('复盘', phrase, root.id);
  const evidence = source('附件说明', phrase + '。', record.id);
  const unrelated = add('另外的复盘', query, root.id);
  source('另一份资料', query + '。', unrelated.id);
  const related = { kind: 'source' as const, id: evidence.id };
  const origin = { kind: 'document' as const, id: record.id };
  expect(await search({ related })).toMatchObject({ expanded: true, total: 1, items: [{ id: record.id }] });
  expect(await search({ kind: 'source', related: origin }))
    .toMatchObject({ expanded: true, total: 1, items: [{ id: evidence.id }] });
  await expect(search({ related: { kind: 'document', id: hidden.id } })).rejects.toThrow('missing');
  revokeSource(evidence.id);
  await expect(search({ related })).rejects.toThrow('missing');
  expect((await search({ kind: 'source', related: origin })).total).toBe(0);
});

test('strict and default continuations cannot be exchanged even when their literal result lists agree', async () => {
  const { root, add, search } = fixture();
  add('文档一', phrase, root.id);
  add('文档二', phrase, root.id);
  const expanded = await search({ limit: 1 });
  expect(expanded).toMatchObject({ expanded: true, total: 2, next: expect.any(String) });
  expect((await search({ strict: true })).total).toBe(0);
  await expect(search({ strict: true, cursor: expanded.next! })).rejects.toThrow('cursor_changed');
  add('原文一', query, root.id);
  add('原文二', query, root.id);
  await expect(search({ cursor: expanded.next! })).rejects.toThrow('cursor_changed');
  const normal = await search({ limit: 1 });
  const strict = await search({ limit: 1, strict: true });
  expect(normal.total).toBe(2);
  expect(strict.items).toEqual(normal.items);
  expect(strict.next).not.toBe(normal.next);
  await expect(search({ strict: true, cursor: normal.next! })).rejects.toThrow('cursor_changed');
  await expect(search({ cursor: strict.next! })).rejects.toThrow('cursor_changed');
  await expect(search({ mode: 'hybrid', strict: true })).rejects.toThrow('invalid');
});

test('obsolete revisions, earlier snapshots and trash do not count as literal hits', async () => {
  const { library, root, add, source, search } = fixture();
  const historical = add('记录', query, root.id);
  const paper = source('资料', '旧快照 ' + query, root.id);
  library.commands.write(owner, historical.id, { ...stamp(1), markdown: phrase });
  library.sources.write(owner, paper.id, { ...stamp(1), title: '资料', text: '现行内容' });
  const removed = add('无关记录', query, root.id);
  const { baseVersion, treeVersion, sourceVersion, previewToken } = library.trash.preview(owner, removed.id, 'trash');
  library.trash.apply(owner, removed.id, { ...stamp(baseVersion), operation: 'trash', treeVersion, sourceVersion, previewToken });
  expect(await search()).toMatchObject({ total: 1, expanded: true, items: [{ id: historical.id, version: 2 }] });
  expect((await search({ strict: true })).total).toBe(0);
});

test('wide expanded continuations reconstruct actual terms and anchors in the same order as a cold query', async () => {
  const { storage, library, add, root } = fixture();
  // Paths alone exceed 1 MiB, so retaining the full response would exceed the small-page cache.
  let parent = root.id;
  for (let depth = 0; depth < 20; depth++) parent = add('层'.repeat(185) + depth, '', parent).id;
  for (let n = 0; n < 110; n++) add('记录 ' + n, phrase + '。', parent);
  const request = { query, limit: 10 };
  const first = await library.discovery.run(owner, request);
  expect(first).toMatchObject({ total: 110, expanded: true, next: expect.any(String) });
  const continuation = { ...request, cursor: first.next! };
  const next = await library.discovery.run(owner, continuation);
  expect(next).toEqual(await createLibrary(storage.documents).discovery.run(owner, continuation));
  expect(next.expanded).toBe(true);
  expect(new Set([...first.items, ...next.items].map(item => item.id)).size).toBe(20);
  for (const hit of next.items) {
    expect(hit.anchorId).toBeTruthy();
    expect(hit.matchedTerms?.length).toBeGreaterThan(0);
  }
});

test('a qualified query matches one complete visible parent, including codes and operations', async () => {
  const { root, hidden, add, search, library, revokePage } = fixture();
  const title = '摄像机维护手册';
  const branches = ['苹果派', '黄桃文档', '安装平台', 'K1项目', 'Atlas平台', 'A区', 'Beta', 'ZBeta'];
  const targets = branches.map(name => {
    const branch = add(name, '', root.id);
    return { branch, leaf: add(title, '', branch.id) };
  });
  for (const [index, name] of branches.entries()) {
    for (const separator of [' ', '的']) {
      const query = name + separator + title;
      const expected = { expanded: true, total: 1, items: [{ id: targets[index]!.leaf.id }] };
      expect(await search({ query })).toMatchObject(expected);
      expect(await library.discovery.run(owner, { query })).toMatchObject(expected);
      expect((await search({ query, strict: true })).total).toBe(0);
    }
  }
  const query = branches[0] + title;
  expect(await search({ query })).toMatchObject({ expanded: true, total: 1, items: [{ id: targets[0]!.leaf.id }] });
  expect((await search({ query: hidden.title + ' ' + title })).total).toBe(0);
  revokePage(targets[0]!.branch.id);
  expect((await search({ query })).total).toBe(0);
});

test('related fallback reuses one authorized relationship projection inside the read snapshot', async () => {
  const { root, source, add, storage, search } = fixture();
  const target = add('记录', phrase, root.id);
  const paper = source('依据', '实验室', target.id);
  for (let n = 0; n < 8; n++) add('无关联' + n, phrase, root.id);
  const linked = vi.spyOn(storage.documents.sources, 'documentIds');
  const citations = vi.spyOn(storage.documents.sources, 'citations');
  const summaries = vi.spyOn(storage.documents, 'summaries');
  const result = await search({ related: { kind: 'source', id: paper.id } });
  expect(result).toMatchObject({ total: 1, expanded: true, items: [{ id: target.id }] });
  expect(linked).toHaveBeenCalledTimes(1);
  expect(citations).toHaveBeenCalledTimes(9);
  expect(summaries).toHaveBeenCalledTimes(1);
});

test('fallback retains single-character subjects, negation and mixed language identifiers', async () => {
  const { add, search, root } = fixture({ key: 'local', embed: async () => { throw new Error('offline'); } });
  add('喂养指南', '小狗喂养方法', root.id);
  add('客户端', '网络连接正常，客户端已经启动', root.id);
  add('编译工具', 'C++2023 编译错误', root.id);
  for (const query of ['猫怎么喂养', '猫的喂养指南', '网络连接不正常', '客户端没有启动', 'C++20编译报错']) {
    expect((await search({ query })).total).toBe(0);
    expect((await search({ query, mode: 'hybrid' })).total).toBe(0);
  }
  const pet = add('小猫', '喂养方法', root.id);
  const failure = add('故障排查', '客户端无法启动', root.id);
  const cpp = add('编译', '请使用 C++20 标准进行编译，记录错误', root.id);
  for (const [query, doc] of [['猫怎么喂养', pet], ['客户端没有启动', failure], ['Ｃ＋＋２０编译报错', cpp]] as const) {
    const result = await search({ query });
    expect(result).toMatchObject({ expanded: true, total: 1, items: [{ id: doc.id }] });
    expect(await search({ query, mode: 'hybrid' })).toEqual({ ...result, semantic: 'unavailable' });
  }
});

test('normalized offsets map to actual, complete substrings in the original excerpt', async () => {
  const { root, add, search } = fixture();
  const snippet = '㍿ ﬁ ﬃ e\u0301 API、api 与 ＡＰＩ 安装后无法启动。';
  add('记录', snippet, root.id);
  const result = await search({ query: 'API安装完打开不了怎么办' });
  expect(result.items[0]).toMatchObject({ snippet,
    matchedTerms: expect.arrayContaining(['API', 'api', 'ＡＰＩ', '安装', '无法启动']) });
});

test('explicit material labels distinguish old notices from instructions about version history', async () => {
  const { root, add, search } = fixture();
  add('查看历史版本的方法', '', root.id);
  const past = add('更换门卡', '', root.id, { tags: ['历史通知'] });
  const live = add('更换门卡', '', root.id);
  expect((await search({ query: '查看历史版本' })).items[0]?.historical).toBeUndefined();
  expect((await search({ query: '更换门卡' })).items).toMatchObject([{ id: live.id }, { id: past.id, historical: true }]);
});

test('FTS rejects a common operation without its symptom before loading candidate details', async () => {
  const { storage, library, add, source } = fixture();
  for (let i = 0; i < 10; i++) {
    add('交付记录' + i, '验证安装后首次离线启动。');
    source('原始资料' + i, '安装步骤与日志摘录。');
  }
  const candidates = vi.spyOn(storage.documents.searchIndex, 'candidates');
  const input = { query: '上次安装完打开不了，最后怎么解决的？' };
  expect((await library.discovery.run(owner, input)).total).toBe(0);
  expect(candidates.mock.results.map(result => result.value)).toEqual([[], []]);
  const answer = add('修复记录', '安装后无法启动，请核对运行时。');
  expect(await library.discovery.run(owner, input)).toMatchObject({ expanded: true, total: 1, items: [{ id: answer.id }] });
  expect(candidates).toHaveLastReturnedWith([{ kind: 'document', id: answer.id }]);
});

test('approximate results preserve explicit outcomes and refuse unrelated symptoms', async () => {
  const { add, root, search } = fixture();
  add('运行记录', '安装后启动成功', root.id);
  add('待办', '安装后未启动，等待测试人员确认。', root.id);
  expect((await search({ query: '安装后不启动' })).total).toBe(0);
  expect((await search({ query: '安装后打开不了怎么办' })).total).toBe(0);
  const failure = add('排障', '安装后无法启动', root.id);
  expect(await search({ query: '安装后不启动' })).toMatchObject({ total: 1, items: [{ id: failure.id }] });
  add('更新后启动失败', '', root.id);
  for (const suffix of ['启动成功', '正常启动', '启动白屏', '启动很慢']) {
    expect((await search({ query: '更新后' + suffix })).total).toBe(0);
  }
});

test('mixed queries keep whole identifiers, preserve original snippet characters and skip unsupported syntax', async () => {
  const { add, root, search } = fixture();
  add('API2', '安装完成，版本 2.4.10。', root.id);
  for (const input of ['API安装', '2.4.1安装完成', 'install setup', '安装#doc/example', '“安装”']) {
    expect((await search({ query: input })).total).toBe(0);
  }
  const doc = add('ＡＰＩ', '安装完成，说明见 https://example.invalid/XR-20', root.id);
  expect(await search({ query: 'API安装' })).toMatchObject({
    expanded: true, total: 1, items: [{ id: doc.id, snippet: 'ＡＰＩ', matchedTerms: ['ＡＰＩ'] }],
  });
  expect(await search({ query: 'XR-20安装' })).toMatchObject({ expanded: true, total: 1, items: [{ id: doc.id }] });
});

test('negated current labels do not promote drafts ahead of an explicitly current document', async () => {
  const { add, library } = fixture();
  const current = add('产品手册（正式版）');
  // The extra literal hit in each draft would win a tie on status, independent of ID ordering.
  const mention = '正在编写产品手册。';
  add('产品手册（非正式版）', mention);
  add('产品手册（不是正式版）', mention);
  add('产品手册（初稿）', mention, null, { tags: ['非现行'] });
  add('产品手册（草稿）', mention, null, {
    properties: [{ name: '状态', state: 'value', value: '非当前有效' }],
  });
  const result = await library.discovery.run(owner, { query: '产品手册' });
  expect(result.total).toBe(5);
  expect(result.items[0]?.id).toBe(current.id);
  expect(result.items.every(hit => !hit.historical)).toBe(true);
});

test('quoted and compound negations stay neutral without hiding a separate current or retired label', async () => {
  const { add, library } = fixture();
  const mention = '编写产品手册。';
  const current = add('产品手册（正式版）');
  const separate = add('产品手册（非正式版）', '', null, { tags: ['现行'] });
  const later = add('产品手册（非「现行」，已生效）');
  const retired = add('产品手册（正式版）', mention, null, { tags: ['已废弃'] });
  const negated = ['不是“正式版”', '非「现行」', '非现行正式版', '并非现行正式版', '非现行的正式版',
    '不属正式版', '不再属于正式版', '不算是‘正式版’'];
  for (const label of negated) {
    add('产品手册（' + label + '）', mention);
  }
  add('产品手册（内测）', mention, null, { tags: ['非 "现行"'] });
  add('产品手册（初稿）', mention, null, {
    properties: [{ name: '状态', state: 'value', value: '不再是『当前有效』' }],
  });
  const { items } = await library.discovery.run(owner, { query: '产品手册' });
  expect(items).toHaveLength(negated.length + 6);
  expect(items.slice(0, 3).map(hit => hit.id).sort()).toEqual([current.id, separate.id, later.id].sort());
  expect(items.filter(hit => hit.historical).map(hit => hit.id)).toEqual([retired.id]);
  expect(items.at(-1)?.id).toBe(retired.id);
});

test.each(['已生效', '当前有效'])('非正式版 followed by %s ranks as current with or without a comma', async status => {
  const { add, library } = fixture();
  const joined = add('产品手册（非正式版' + status + '）');
  const separated = add('产品手册（非正式版，' + status + '）');
  // An extra body match puts the draft ahead of either title if the affirmative marker is lost.
  const draft = add('产品手册（草稿）', '产品手册正在编写。');
  const retired = add('产品手册（归档）', '', null, { tags: ['非正式版' + status, '已废弃'] });
  const { items } = await library.discovery.run(owner, { query: '产品手册' });
  expect(items.slice(0, 2).map(hit => hit.id).sort()).toEqual([joined.id, separated.id].sort());
  expect(items.slice(2)).toMatchObject([{ id: draft.id }, { id: retired.id, historical: true }]);
});

test.each([['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['"', '"'], ["'", "'"]])(
  'a negation covers the whole %squoted statement%s but not a later effective date or status', async (open, close) => {
    const { add, library } = fixture();
    const quoted = (text: string) => open + text + close;
    const status = (value: string): PageMetadata => ({ properties: [{ name: '状态', state: 'value', value }] });
    const denied = '并非' + quoted('正式版已生效');
    const current = [
      add('产品手册（非' + quoted('正式版') + '已生效）'),
      add('产品手册（试行）', '', null, { tags: ['非' + quoted('现行') + '，已生效'] }),
      add('产品手册（补充）', '', null, status(denied + '，当前有效')),
      add('产品手册（公告）', '', null, { tags: [denied, '当前有效'] }),
    ];
    // An extra body match would put each denied statement ahead of the current ones on a status tie.
    const mention = '编写产品手册。';
    add('产品手册（' + denied + '）', mention);
    add('产品手册（非现行的' + quoted('正式版') + '）', mention);
    add('产品手册（草稿）', mention, null, { tags: ['不是' + quoted('正式版当前有效')] });
    add('产品手册（初稿）', mention, null, status('不算是 ' + quoted('本次发布的正式版，已生效')));
    const retired = add('产品手册（归档）', mention, null, { tags: ['已废弃', '非' + quoted('正式版') + '已生效'] });
    const { items } = await library.discovery.run(owner, { query: '产品手册' });
    expect(items).toHaveLength(9);
    expect(items.slice(0, current.length).map(hit => hit.id).sort()).toEqual(current.map(doc => doc.id).sort());
    expect(items.filter(hit => hit.historical).map(hit => hit.id)).toEqual([retired.id]);
    expect(items.at(-1)?.id).toBe(retired.id);
  },
);

test('a denial of retirement preserves independent status markers within and across labels', async () => {
  const { add, library } = fixture();
  const status = (value: string): PageMetadata => ({ properties: [{ name: '状态', state: 'value', value }] });
  const current = [
    add('产品手册（并非“已废弃”，当前有效）'),
    add('产品手册（公告）', '', null, { tags: ['不是「已停用」', '现行'] }),
    add('产品手册（补充）', '', null, status('并非已失效，已生效')),
  ];
  const mention = '编写产品手册。';
  const draft = add('产品手册（草稿）', mention, null, status('并非“正式版已废止”'));
  const retired = [
    add('产品手册（不是“已作废”，但已停用）', mention),
    add('产品手册（并非已废止，当前有效）', mention, null, { tags: ['已废弃'] }),
    add('产品手册（现行）', mention, null, status('不再适用')),
  ];
  const { items } = await library.discovery.run(owner, { query: '产品手册' });
  expect(items.slice(0, current.length).map(hit => hit.id).sort()).toEqual(current.map(doc => doc.id).sort());
  expect(items[current.length]?.id).toBe(draft.id);
  expect(items.filter(hit => hit.historical).map(hit => hit.id).sort()).toEqual(retired.map(doc => doc.id).sort());
});

test.each(['当前有效', '已生效'])('a negated %s modifier also covers the quoted version name', async modifier => {
  const { add, library } = fixture();
  const current = add('产品手册（正式版）');
  const mention = '编写产品手册。';
  add('产品手册（非' + modifier + '的“正式版”）', mention);
  add('产品手册（内测）', mention, null, { tags: ['不是' + modifier + '的「正式版」'] });
  add('产品手册（初稿）', mention, null, {
    properties: [{ name: '版本状态', state: 'value', value: '不算是 ' + modifier + '的 "正式版"' }],
  });
  const { items } = await library.discovery.run(owner, { query: '产品手册' });
  expect(items).toHaveLength(4);
  expect(items[0]?.id).toBe(current.id);
  expect(items.every(hit => !hit.historical)).toBe(true);
});

test('retired labels are visible but do not penalize a request for that historical status', async () => {
  const { add, root, search } = fixture();
  const former = add('度假制度已废止', '', root.id);
  const current = add('修订公告', '度假制度已废止，改用新规。', root.id);
  const older = add('旧版安装手册', '', root.id);
  expect((await search({ query: '度假制度' })).items.map(hit => hit.id)).toEqual([current.id, former.id]);
  expect((await search({ query: '度假制度 已废止' })).items[0]).toMatchObject({ id: former.id, historical: true });
  expect((await search({ query: '安装手册' })).items[0]).toMatchObject({ id: older.id, historical: true });
});

test('a complete phrase ranks ahead of joined words and scattered mentions in the same field', async () => {
  const { add, root, search } = fixture();
  const loose = add('日志相关的后续轮转任务', '', root.id);
  const joined = add('日志轮转任务', '', root.id);
  const exact = add('日志 轮转任务', '', root.id);
  expect((await search({ query: '日志 轮转' })).items.map(hit => hit.id)).toEqual([exact.id, joined.id, loose.id]);
});

test('a disabled or unavailable local provider keeps the same offline expansion and never sees invented terms', async () => {
  const embed = vi.fn<EmbeddingProvider['embed']>(async () => { throw new Error('offline'); });
  const { storage, root, actor, add, search } = fixture({ key: 'offline', embed });
  add('记录', phrase, root.id);
  const offline = await search();
  expect(offline).toMatchObject({ total: 1, semantic: 'off', expanded: true });
  const local = createLibrary(storage.documents);
  expect(await local.discovery.run(actor, { query, mode: 'hybrid' })).toEqual({ ...offline, semantic: 'disabled' });
  expect(embed).not.toHaveBeenCalled();
  expect(await search({ mode: 'hybrid' })).toEqual({ ...offline, semantic: 'unavailable' });
  expect(embed).toHaveBeenCalledExactlyOnceWith([query], expect.any(AbortSignal));
});
