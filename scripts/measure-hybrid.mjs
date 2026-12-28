// Run from the workspace root after building. Vectors below are deterministic
// test inputs for scheduling and rank fusion, not measurements of a real model.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Agents, createLibrary } from '../packages/core/dist/index.js';
import { openMemoryStorage } from '../packages/database/dist/index.js';

const owner = 'tester';
const stamp = () => ({ baseVersion: 0, requestId: randomUUID() });

async function scenario(run) {
  const storage = openMemoryStorage();
  const calls = [];
  const vectors = new Map();
  const app = createLibrary(storage.documents, {
    embedding: {
      key: 'synthetic-hybrid-probe',
      async embed(inputs) {
        calls.push(inputs);
        return inputs.map(text => vectors.get(text) ?? [0, 1]);
      },
    },
  });
  try {
    storage.auth.createOwner(owner, 'Tester', 'disabled');
    const doc = (title, markdown) => app.commands.write(owner, null, { ...stamp(), title, markdown });
    const source = (title, text, author) => app.sources.write(owner, null, { ...stamp(), title, text, author });
    async function search(query, mode = 'hybrid') {
      calls.length = 0;
      const { items, semantic } = await app.discovery.run(owner, { query, mode });
      const batches = calls.slice(1);
      return {
        semantic, titles: items.map(hit => hit.title), embedded: batches.flat().length,
        maxBatch: Math.max(0, ...batches.map(batch => batch.length)),
      };
    }
    return await run({ vectors, doc, source, search });
  } finally {
    app.attachments.close();
    storage.close();
  }
}

const coverage = await scenario(async ({ vectors, doc, source, search }) => {
  const query = '如何限制历史记录占用的空间';
  const solution = '按周分割旧文件并压缩归档。';
  const evidence = '值班笔记说明了如何压缩旧文件。';
  vectors.set(query, [1, 0]).set(solution, [1, 0]).set(evidence, [4, 3]);
  doc('例行日志', Array.from({ length: 120 }, (_, i) => '常规记录 ' + i).join('\n\n'));
  doc('维护手册', solution);
  source('值班手记', evidence, '操作员');
  return { first: await search(query), second: await search(query) };
});

const fusion = await scenario(async ({ vectors, doc, source, search }) => {
  const query = '连接超时';
  const answer = '连接超时后，降低并发数，启用退避重试。';
  const related = '请求长时间无响应时检查代理。';
  vectors.set(query, [1, 0]).set(answer, [5, 1]).set(related, [1, 0]);
  doc('网络排障', answer);
  source('排班表', '周末值班轮换。', '连接超时统计小组');
  doc('代理手册', related);
  return { text: await search(query, 'text'), hybrid: await search(query) };
});

// Text mode reads FTS candidates. Configured hybrid mode starts with all
// visible passages. A model failure must leave the same entire result set,
// even when paging or combining graph, metadata and permission filters.
async function compareFallback() {
  const storage = openMemoryStorage();
  const app = createLibrary(storage.documents, {
    embedding: { key: 'offline', async embed() { throw new Error('offline'); } },
  });
  try {
    storage.auth.createOwner(owner, 'Tester', 'disabled');
    const add = (title, markdown = '', parentId = null, metadata = {}) =>
      app.commands.write(owner, null, { ...stamp(), title, markdown, parentId, ...metadata });
    const root = add('晨光计划');
    const other = add('黄昏计划');
    const branch = add('应用分支', '', root.id);
    const agents = new Agents(storage.agents);
    const reader = agents.authenticate(agents.create(owner, { name: 'Reader', rootId: root.id, access: 'read' }).apiKey);
    const docs = [], sources = [];
    for (let i = 0; i < 68; i++) {
      const title = 'FAQ ' + i + ' ' + ['离线运行', '安装后', '启动失败', '中文输入'][i % 4];
      const body = ['安装后无法启动', '权限申请', '断线后重试', '网络设置异常', '诊断照明', '㍻ 阅读问题'][i % 6];
      const doc = add(title, body, i % 11 ? branch.id : other.id, {
        tags: ['例子', '类别' + (i % 3)],
        properties: [{ name: '地区', state: 'value', value: ['西北', '东北', '南方'][i % 3] }],
      });
      docs.push(doc);
      sources.push(app.sources.write(owner, null, { ...stamp(), documentId: doc.id, documentVersion: doc.version,
        title: '原始资料' + i, text: ['安装后启动失败', '装机失败', '离线启动失败', '阅读设置'][i % 4] }));
    }
    const queries = ['应用分支 启动失败', '晨光计划的网络错误', '权限申请怎么办', '离线运行', '安装完打开不了',
      '离线启动失败', '装机失败', '中文输入问题', '阅读', 'FAQ 23 阅读', '网络配置故障', '安装', '启动', '如何装机',
      '如何启动', '如何阅读', '资料', '网络异常', '更新网络', '打印机', '装机', '断线后重试', '断网后重试',
      '装机失败 文档', '安装后无法启动怎么办'];
    const filters = [{}, { kind: 'source' }, { kind: 'document' }, { tag: '类别2' }, { property: { name: '地区', value: '东北' } },
      { rootId: root.id }, { rootId: branch.id, tag: '类别1' }, { related: { kind: 'source', id: sources[1].id } },
      { related: { kind: 'document', id: docs[2].id } }];
    let comparisons = 0, pages = 0;
    const limit = 7;
    for (const actor of [reader, owner]) for (const query of queries) for (const filter of filters) {
      const request = { query, ...filter, limit };
      let plain, fallback, total, offset = 0;
      const seen = new Set();
      do {
        plain = await app.discovery.run(actor, { ...request, mode: 'text', cursor: plain?.next });
        fallback = await app.discovery.run(actor, { ...request, mode: 'hybrid', cursor: fallback?.next });
        assert.equal(plain.semantic, 'off');
        assert.equal(fallback.semantic, 'unavailable');
        total ??= plain.total;
        assert.equal(plain.total, total);
        assert.equal(plain.items.length, Math.min(limit, total - offset));
        offset += plain.items.length;
        for (const item of plain.items) seen.add(item.kind + ':' + item.id);
        assert.equal(seen.size, offset);
        assert.equal(Boolean(plain.next), offset < total);
        // Cursor hashes intentionally bind different modes.
        assert.deepEqual({ ...fallback, semantic: 'off', next: !!fallback.next }, { ...plain, next: !!plain.next }, query);
        pages += 2;
      } while (plain.next);
      comparisons++;
    }
    return { comparisons, pages };
  } finally {
    app.attachments.close();
    storage.close();
  }
}

console.log(JSON.stringify({ node: process.version, coverage, fusion, fallback: await compareFallback() }));
