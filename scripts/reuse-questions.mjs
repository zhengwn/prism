// Core-level discovery checks derived from docs/SCENARIOS.md. Kept apart
// from the MCP response measurements so each layer has its own baseline.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Agents, createLibrary } from '../packages/core/dist/index.js';
import { openMemoryStorage } from '../packages/database/dist/index.js';

const owner = 'sample';
const stamp = (baseVersion = 0) => ({ baseVersion, requestId: randomUUID() });

export async function reuseQuestions() {
  const storage = openMemoryStorage();
  const { commands, queries, discovery, sources, attachments } = createLibrary(storage.documents);
  try {
    storage.auth.createOwner(owner, 'Demo', 'disabled');
    const agents = new Agents(storage.agents);
    const grant = (name, rootId, access = 'read') =>
      agents.authenticate(agents.create(owner, { name, rootId, access }).apiKey);
    const labels = new Map();
    function add(key, title, markdown, parentId = null, actor = owner) {
      const page = commands.write(actor, null, { ...stamp(), title, markdown, parentId });
      labels.set(page.id, key);
      return page.id;
    }
    const root = add('index', '知识库', '');
    const atlas = add('atlas', 'Atlas', '发布讨论', root);
    const boreal = add('boreal', 'Boreal', '发布讨论', root);
    const writer = grant('A', atlas, 'write');
    const readers = { B: grant('B', atlas), C: grant('C', root), D: grant('D', boreal) };
    const title = '桌面应用交付环境复盘';
    const background = '开发机运行正常，干净环境安装后无法启动。\n\n单独重建前端无效。将运行时打入安装包后，首次离线启动成功。\n\n' +
      '发布前增加干净环境检查，因为开发机已有的依赖可能掩盖交付问题。\n\n曾讨论更换打包框架，未尝试。\n\n';
    const doc = add('handoff', title, background + 'macOS 全部机型都已通过。没有 Windows 或升级安装的验证结果。', atlas, writer);
    const correction = '仅在 Apple Silicon 测试机 A 上验证了 macOS 首次离线启动。没有 Windows 或升级安装的验证结果。';
    commands.write(owner, doc, { ...stamp(1), markdown: background + correction });
    assert.ok(queries.read(readers.B, doc, undefined, 2).markdown.includes(correction));
    add('control', '安装指南', '全新环境已安装运行时并试过启动，运行正常。', atlas);
    add('other', title, '干净环境安装后无法启动。重建前端后正常。Windows 已经可以发布。', boreal);
    const video = add('video', '两天开发记账应用', '作者用 AI 在两天内完成记账应用原型，视频没有展示长期维护成本。', root);
    const clip = sources.write(owner, null, { ...stamp(), title: '记账应用开发演示',
      text: '02:30 我用 AI 两天开发记账应用原型。', documentId: video, documentVersion: 1 });
    labels.set(clip.id, 'clip');
    commands.write(owner, video, { ...stamp(1), citation: {
      sourceId: clip.id, snapshot: 1, locator: '02:30', quote: '我用 AI 两天开发记账应用原型。',
    } });
    add('contrast', '原型两天，上线三个月', '正式交付增加了数据迁移、测试和维护成本。', root);
    add('ledger', '记账软件安装问题', '卸载旧版本，再重装。', root);

    const question = 'Atlas 上次装好后为什么打不开？Windows 也可以发了吗？';
    const cases = [
      ['B', question, ['handoff']], ['C', question, ['handoff']], ['D', question, []],
      ['C', 'Atlas 安装后无法启动', ['handoff']], ['C', 'Boreal 安装后无法启动', ['other']],
      ['C', 'Atlas 安装完打开不了怎么办', ['handoff']], ['B', '上次装好后为什么打不开？', ['handoff']],
      ['B', '上次安装完打开不了，最后怎么解决的？', ['handoff']], ['B', 'Atlas 上次装好后为什么打不开', ['handoff']],
      ['B', 'Atlas Windows 验证结果', ['handoff']], ['B', '测试机 A', ['handoff']],
      ['B', 'macOS 全部机型都已通过', []], ['B', 'Boreal 安装后无法启动', []],
      ['C', '好像有人用两天做了记账软件', ['video', 'clip']], ['C', '两天做了记账软件', ['video', 'clip']],
      ['C', '两天 记账', ['clip', 'video']], ['C', '原型两天，上线三个月', ['contrast']],
      ['C', '两天 记账 维护成本', ['video']], ['C', '记账软件 安装', ['ledger']],
      ['C', '两天开发天气软件', []], ['B', '两天 记账', []],
    ];
    const rows = [];
    for (const [reader, query, relevant] of cases) {
      const answer = await discovery.run(readers[reader], { query, limit: 10 });
      const names = answer.items.map(hit => {
        if (hit.id === doc) {
          assert.equal(hit.version, 2);
          assert.ok(!hit.snippet.includes('全部机型'));
        }
        const key = labels.get(hit.id);
        assert.ok(key);
        if (reader === 'B') assert.ok(['atlas', 'handoff', 'control'].includes(key));
        if (reader === 'D') assert.ok(['boreal', 'other'].includes(key));
        return key;
      });
      rows.push({ reader, query, relevant, names, expanded: !!answer.expanded });
    }
    const positive = rows.filter(row => row.relevant.length);
    const negative = rows.filter(row => !row.relevant.length);
    return { positives: positive.length, hit1: positive.filter(row => row.relevant.includes(row.names[0])).length,
      empty: positive.filter(row => !row.names.length).length, negative: negative.length,
      wrong: negative.filter(row => row.names.length).length, rows };
  } finally {
    attachments.close();
    storage.close();
  }
}
