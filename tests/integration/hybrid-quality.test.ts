import { execFileSync } from 'node:child_process';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createLibrary, type EmbeddingProvider } from '../../packages/core/src/index.js';
import { balancedPassages, semanticBoost } from '../../packages/core/src/semantic.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const owner = 'owner';

function fixture(embedding: EmbeddingProvider) {
  const storage = openMemoryStorage();
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const app = createLibrary(storage.documents, { embedding });
  onTestFinished(() => {
    app.attachments.close();
    storage.close();
  });
  const page = (title: string, markdown: string) =>
    app.commands.write(owner, null, { title, markdown, requestId: crypto.randomUUID(), baseVersion: 0 });
  return { ...app, page };
}

// The child runs the entire fallback matrix in addition to the ranking
// examples. Bound the synchronous child itself on slower shared runners.
test('hybrid search covers later items within 96 texts and preserves paged offline results', { timeout: 30_000 }, () => {
  const stats = JSON.parse(execFileSync(process.execPath, ['scripts/measure-hybrid.mjs'], {
    encoding: 'utf8', timeout: 25_000,
  }));
  expect(stats.fallback).toEqual({ comparisons: 450, pages: 1242 });
  expect(stats.coverage.first).toEqual({
    semantic: 'partial', titles: ['维护手册', '值班手记'], embedded: 96, maxBatch: 16,
  });
  expect(stats.coverage.second).toEqual({
    semantic: 'ready', titles: ['维护手册', '值班手记'], embedded: 29, maxBatch: 16,
  });
  expect(stats.fusion.text).toMatchObject({ titles: ['排班表', '网络排障'], semantic: 'off', embedded: 0 });
  expect(stats.fusion.hybrid).toMatchObject({ titles: ['网络排障', '排班表', '代理手册'], semantic: 'ready' });
});

test('fair scheduling emits each passage once and preserves the original order within each item', () => {
  const items = [['A', 'a1', 'a2', 'a3'], ['B'], ['C', 'c1', 'c2'], ['D', 'd1']];
  const render = (lines: string[]) => lines.map(text => ({ key: lines[0]!, text, snippet: text }));
  expect([...balancedPassages(items, render)].map(p => p.text))
    .toEqual(['A', 'a1', 'B', 'C', 'c1', 'D', 'd1', 'a2', 'a3', 'c2']);
  expect([...balancedPassages([items[0]!], render)]).toEqual(render(items[0]!));
});

test('a fresh passage wins an equal-score tie with later cached text without leaking another document’s anchor', async () => {
  const calls: string[][] = [];
  const query = 'synthetic inquiry';
  const { discovery, page, queries } = fixture({
    key: 'equal-score',
    async embed(texts) {
      calls.push(texts);
      return texts.map(text => text === query || text.endsWith('片段') ? [1, 0] : [0, 1]);
    },
  });
  const older = page('预热', '后置片段');
  await discovery.run(owner, { query, mode: 'hybrid' });
  calls.length = 0;
  const newer = page('核对', '前置片段\n\n后置片段\n\n前置片段');
  const latest = await discovery.run(owner, { query, mode: 'hybrid' });
  expect(calls).toEqual([[query], ['核对', '前置片段']]);
  for (const [id, expected] of [[older.id, '后置片段'], [newer.id, '前置片段']] as const) {
    const hit = latest.items.find(item => item.id === id)!;
    expect(hit).toMatchObject({ field: 'semantic', snippet: expected, anchorId: expect.any(String) });
    expect(queries.read(owner, id, hit.anchorId, hit.version).markdown.trim()).toBe(expected);
  }
  expect(await discovery.run(owner, { query, mode: 'hybrid' })).toEqual(latest);
});

test('semantic confidence can break a weak lexical lead but never overtakes an exact title or changes offline ordering', async () => {
  expect(semanticBoost(0.649)).toBe(0);
  expect(semanticBoost(0.65)).toBe(0.65);
  expect(semanticBoost(1)).toBeCloseTo(4);
  expect(semanticBoost(1 + Number.EPSILON)).toBeCloseTo(4);
  const query = '访问超时';
  const answer = '访问超时应检查 DNS 配置。';
  let fail = false;
  const { discovery, page, sources } = fixture({
    key: 'mixed',
    async embed(texts) {
      if (fail) throw new Error('offline');
      return texts.map(text => text === query || text === answer ? [1, 0] : [0, 1]);
    },
  });
  const title = page(query, '规范');
  const strong = page('排查', answer);
  const weak = sources.write(owner, null, {
    title: '记录', author: '访问超时项目组', text: '会议纪要', requestId: crypto.randomUUID(), baseVersion: 0,
  });
  const strict = await discovery.run(owner, { query });
  expect(strict.items.map(item => item.id)).toEqual([title.id, weak.id, strong.id]);
  const hybrid = await discovery.run(owner, { query, mode: 'hybrid' });
  expect(hybrid.items.map(item => item.id)).toEqual([title.id, strong.id, weak.id]);
  expect(hybrid.items[1]).toMatchObject({ field: 'body', snippet: answer, anchorId: expect.any(String) });
  fail = true;
  expect(await discovery.run(owner, { query, mode: 'hybrid' })).toEqual({ ...strict, semantic: 'unavailable' });
});

test.each(['throw', 'hole', 'sparse row', 'null row', 'not an array', 'shortened input', 'reordered input'])(
  'a local adapter returning %s keeps lexical results and leaves the entire failed batch uncached', async failure => {
    const calls: string[][] = [];
    let valid = false;
    const { discovery, page } = fixture({
      key: 'invalid-batch',
      embed(texts) {
        calls.push(texts);
        if (valid || texts.length === 1) return Promise.resolve(texts.map(() => [1, 0]));
        if (failure === 'throw') throw new Error('private provider diagnostic');
        if (failure === 'shortened input') return Promise.resolve(texts.splice(0, 1).map(() => [1, 0]));
        if (failure === 'reordered input') return Promise.resolve(texts.reverse().map(() => [1, 0]));
        const incomplete = [[1, 0]];
        incomplete.length = texts.length;
        if (failure === 'sparse row') {
          const sparse = [1];
          sparse.length = 2;
          return Promise.resolve([[1, 0], sparse]);
        }
        const malformed: unknown = failure === 'hole' ? incomplete
          : failure === 'null row' ? [[1, 0], null] : { length: texts.length };
        return Promise.resolve(malformed as number[][]);
      },
    });
    const doc = page('网络排障', '连接超时后检查网络。');
    const search = () => discovery.run(owner, { query: '连接超时', mode: 'hybrid' });
    expect(await search()).toMatchObject({ semantic: 'unavailable', items: [{ id: doc.id, field: 'body' }] });
    valid = true;
    expect(await search()).toMatchObject({ semantic: 'ready', items: [{ id: doc.id }] });
    expect(calls[1]).toEqual([doc.title, doc.markdown]);
    expect(calls[3]).toEqual(calls[1]);
  },
);

test('a stalled adapter cannot hold a search beyond the deadline or cache a late batch', async () => {
  const calls: string[][] = [];
  let release!: (vectors: number[][]) => void;
  const pending = new Promise<number[][]>(resolve => { release = resolve; });
  const deadline = new AbortController();
  const { discovery, page } = fixture({
    key: 'timeout',
    async embed(inputs) {
      calls.push(inputs);
      if (calls.length === 2) {
        deadline.abort();
        return pending;
      }
      return inputs.map(() => [1, 0]);
    },
  });
  const doc = page('故障排查', '安装后无法启动。');
  const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  onTestFinished(() => timer.mockRestore());
  const search = () => discovery.run(owner, { mode: 'hybrid', query: '安装启动失败' });
  const result = await search();
  expect(timer).toHaveBeenCalledWith(10_000);
  expect(result).toMatchObject({ semantic: 'unavailable', expanded: true, items: [{ id: doc.id }] });
  release([[0, 1], [0, 1]]);
  expect(await search()).toMatchObject({ semantic: 'ready', items: [{ id: doc.id }] });
  expect(calls[3]).toEqual([doc.title, doc.markdown]);
});

test('very small finite query coordinates cannot inflate a low cosine above the threshold', async () => {
  const query = '其他主题';
  const { discovery, page } = fixture({
    key: 'small-coordinates',
    async embed(inputs) {
      return inputs.map(text => text === query ? [Number.MIN_VALUE, Number.MIN_VALUE] : [1, -0.2]);
    },
  });
  page('例行日志', '维护记录');
  expect(await discovery.run(owner, { mode: 'hybrid', query })).toMatchObject({ semantic: 'ready', total: 0 });
});

test('client cancellation interrupts a stalled query without returning a fallback page or sending content', async () => {
  const client = new AbortController();
  const calls: string[][] = [];
  const { discovery, page } = fixture({
    key: 'cancel',
    embed(inputs) {
      calls.push(inputs);
      client.abort(new Error('caller stopped'));
      return new Promise<number[][]>(() => {});
    },
  });
  page('网络排障', '连接超时后检查网络。');
  await expect(discovery.run(owner, { mode: 'hybrid', query: '连接超时' }, client.signal)).rejects.toThrow('caller stopped');
  expect(calls).toEqual([['连接超时']]);
});
