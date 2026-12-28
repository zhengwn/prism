import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { Agents, Documents } from '../../packages/core/src/index.js';
import { markdownExport, type ExportFile } from '../../packages/core/src/markdown-export.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';
import { parseMarkdown } from '../../packages/markdown/src/index.js';

const owner = 'test-owner';
const stamp = (baseVersion = 0) => ({ requestId: randomUUID(), baseVersion });
function fixture() {
  const storage = openMemoryStorage();
  const store = storage.documents;
  const docs = new Documents(store);
  onTestFinished(() => { docs.attachments.close(); storage.close(); });
  storage.auth.createOwner(owner, 'tester', 'synthetic-credential');
  const agents = new Agents(storage.agents);
  const add = (title: string, markdown = '', parentId?: string) =>
    docs.write(owner, null, { ...stamp(), title, markdown, parentId });
  function upload(name: string, data = 'same bytes') {
    const id = randomUUID();
    const buffer = Buffer.from(data);
    docs.attachments.upload(owner, { id, name, size: buffer.length, offset: 0 }, buffer);
    return id;
  }
  function trash(id: string, operation: 'trash' | 'restore') {
    const { treeVersion, baseVersion, sourceVersion, previewToken } = docs.trash.preview(owner, id, operation);
    docs.trash.apply(owner, id, { requestId: randomUUID(), operation, treeVersion, baseVersion, sourceVersion, previewToken });
  }
  return { docs, store, agents, add, upload, trash, render: () => markdownExport(store, owner) };
}

function text(files: ExportFile[], path: string) {
  const value = files.find(file => file.path === path)?.content;
  if (typeof value !== 'string') throw new Error('Missing rendered Markdown file.');
  return value;
}
function current(files: ExportFile[], id: string) {
  const file = files.find(item => /^(documents|sources)\//.test(item.path) && item.path.endsWith('--' + id + '.md'));
  if (!file) throw new Error('Missing current item.');
  return file.path;
}

const revision = (id: string, version: number) => 'history/documents/' + id + '/v' + version + '.md';
const snapshot = (id: string, version: number) => 'history/sources/' + id + '/v' + version + '.md';

// Resolve the generated destinations independently, as an ordinary offline Markdown reader would.
function checkLinks(files: ExportFile[]) {
  const known = new Map(files.map(item => [item.path, item.content]));
  expect(known.size).toBe(files.length);
  for (const { path, content } of files) {
    if (typeof content !== 'string') continue;
    const pending = parseMarkdown(content).children;
    while (pending.length) {
      const node = pending.pop()!;
      if ('children' in node) pending.push(...node.children);
      if (node.type === 'image') throw new Error('Unexpected image generated from metadata.');
      if (node.type !== 'link' && node.type !== 'definition') continue;
      if (/^https?:/.test(node.url)) continue;
      const [href, anchor] = node.url.split('#');
      const target = href ? posix.join(posix.dirname(path), decodeURIComponent(href)) : path;
      expect(known.has(target), 'Broken destination in ' + path + ' → ' + target).toBe(true);
      if (anchor) expect(known.get(target)).toContain('<a id="' + anchor + '"></a>');
    }
  }
}

test('absolute autolinks and definition destinations export as working Markdown without changing external links or code', () => {
  const { add, docs, store } = fixture();
  const target = add('Decision', 'Original evidence');
  const origin = 'https://prism.example.invalid';
  const url = origin + '/#doc/' + target.id + '/revisions/1';
  const outside = url.replace('prism.', 'other.');
  const report = add('Report', [url, '<' + url + '>', '[source][ref]', '[ref]: ' + url, outside, '`' + url + '`'].join('\n\n'));
  const first = docs.references(owner, report.id).anchors[0]!;
  add('Citing the autolink', '[pin](#doc/' + report.id + '/anchors/' + first.id + ')');
  docs.write(owner, target.id, { ...stamp(1), markdown: 'Revised' });
  const files = markdownExport(store, owner, origin);
  const body = text(files, current(files, report.id)).split('## 正文')[1]!;
  expect(body.split(revision(target.id, 1))).toHaveLength(4);
  expect(body).toContain(outside);
  expect(body).toContain('`' + url + '`');
  expect(text(files, revision(target.id, 1))).toContain('Original evidence');
  expect(markdownExport(store, owner, 'https://another.invalid').some(file => file.path === revision(target.id, 1))).toBe(false);
  checkLinks(files);
});

test('the catalog preserves labels and metadata without trusting user titles as file paths or syntax', () => {
  const { add, docs, render } = fixture();
  const names = ['CON', 'aux.txt', '.', '..', '/../../', 'a/b', 'a\\b', 'Ａ', 'a', 'a', 'Ä', 'A\u0308',
    '🧭', 'LPT1. ', 'A:#§%?|*<>', '隐藏](../../outside.md) ![图](file:///tmp)', '글'.repeat(199)];
  const roots = names.map(name => add(name));
  const page = docs.write(owner, null, {
    ...stamp(), title: '标题', parentId: roots[0]!.id, markdown: '## 目录项\r\n\r\n正文保留。\r\n',
    tags: ['复盘', '检查'], properties: [
      { name: '环境', state: 'value', value: '开发机' }, { name: '平台', state: 'unverified' },
      { name: '记录', state: 'unset' }, { name: '缺陷', state: 'not_applicable' },
    ],
  });
  const files = render();
  expect(files).toEqual(render());
  expect(files).toHaveLength(names.length + 2);
  const indexed = text(files, 'index.md');
  const paths = files.map(file => file.path.normalize('NFKC').toLowerCase());
  expect(new Set(paths).size).toBe(paths.length);
  for (const { path } of files) {
    expect(path).not.toMatch(/^[./]|[\\:*?"<>|%#\p{Cc}\p{Cf}]/u);
    for (const part of path.split('/')) {
      expect(part).not.toMatch(/^(?:\.{1,2}|con|nul|aux|prn|lpt\d|com\d)(?:\.|$)|[. ]$/i);
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(240);
      expect(Buffer.byteLength(part.normalize('NFD'))).toBeLessThanOrEqual(240);
    }
  }
  for (const root of roots) expect(indexed).toContain(root.id);
  for (const root of roots) {
    const yaml = text(files, current(files, root.id)).split('\n').find(line => line.startsWith('title: '))!;
    expect(JSON.parse(yaml.slice('title: '.length))).toBe(root.title);
  }
  const path = current(files, page.id);
  expect(posix.dirname(path)).toBe(current(files, roots[0]!.id).slice(0, -3));
  const copy = text(files, path);
  expect(copy).toContain('parentId: "' + roots[0]!.id + '"');
  expect(copy).toContain('tags: ["复盘","检查"]');
  expect(copy).toContain('properties: ' + JSON.stringify(page.properties));
  expect(copy).toContain('## 目录');
  expect(copy).toContain(page.markdown);
  expect(text(files, current(files, roots[0]!.id))).toContain('## 子文档');
  checkLinks(files);
});

test('case-only renames do not alias old files, their descendants or their incoming links', () => {
  const { add, docs, render } = fixture();
  const root = add('Atlas');
  const page = add('Report', '', root.id);
  const ref = add('Target', '[child](#doc/' + page.id + ')');
  const material = docs.sources.write(owner, null, { ...stamp(), title: 'PDF', text: 'Study' });
  const old = render();
  docs.write(owner, root.id, { ...stamp(1), title: 'atlas' });
  docs.sources.write(owner, material.id, { ...stamp(1), title: 'pdf', text: 'Study' });
  const files = render();
  for (const item of [root, page, material]) {
    expect(current(files, item.id).toLowerCase()).not.toBe(current(old, item.id).toLowerCase());
  }
  const report = text(files, current(files, ref.id));
  expect(report).not.toContain(current(old, page.id).slice('documents/'.length));
  expect(report).toContain(current(files, page.id).slice('documents/'.length));
  checkLinks(files);
});

test('real inline and reference destinations move with the tree while fixed sections and paragraphs stay pinned', () => {
  const { add, docs, render } = fixture();
  const project = add('甲项目');
  const target = add('旧名字', '## 结论\r\n\r\n- 验证原句。\r\n', project.id);
  const [section, paragraph] = docs.references(owner, target.id).anchors;
  const root = '#doc/' + target.id;
  const raw = '[实时](' + root + ')';
  const sample = '`' + raw + '`\n\n~~~md\n' + raw + '\n~~~\n\n![示意](' + root + ')';
  const report = add('另一个项目', [
    '\uFEFF' + raw, '[**保留别名**](<' + root + '/revisions/1/anchors/' + paragraph!.id + '> "保留标题")',
    '[定位原章节][evidence]', '[evidence]: ' + root + '/revisions/1/anchors/' + section!.id + ' "证据"',
    '[旧定位](' + root + '/anchors/' + paragraph!.id + ')', '[不存在](' + root + '/revisions/99)',
    '[外部](https://example.invalid/page' + root + ')', '[编码](&#35;doc/' + target.id + ')', sample,
  ].join('\n\n'));
  const original = render();
  const history = revision(target.id, 1);
  const path = current(original, report.id);
  expect(text(original, path)).toContain('(' + '../' + history + '#prism-' + section!.id + ')');
  expect(text(original, path)).toContain('[**保留别名**](<../' + history + '#prism-' + paragraph!.id + '> "保留标题")');
  expect(text(original, history)).toContain('<a id="prism-' + paragraph!.id + '"></a>验证原句。');
  expect(text(original, history)).toContain('## 反向链接');
  expect(text(original, path)).toContain('## 出链');
  const next = add('后来建立的上级');
  docs.write(owner, target.id, { ...stamp(1), title: '新版正文', markdown: '完全替换。' });
  const { previewToken, treeVersion, baseVersion } = docs.tree.preview(owner, project.id, { parentId: next.id });
  docs.tree.apply(owner, project.id, 'move', {
    ...stamp(baseVersion), previewToken, treeVersion, parentId: next.id, acceptExpansion: false,
  });
  const files = render();
  const updated = text(files, path);
  expect(current(files, target.id)).toContain(next.id);
  expect(updated).not.toContain(encodeURIComponent('旧名字') + '--');
  expect(updated).toContain('[实时](./' + current(files, target.id).split('/').slice(1).map(encodeURIComponent).join('/') + ')');
  expect(updated).toContain('[evidence]: ../' + history + '#prism-' + section!.id + ' "证据"');
  expect(updated).toContain('[旧定位](#prism-unavailable)');
  expect(updated).toContain('[不存在](#prism-unavailable)');
  expect(updated).toContain('目标、版本或定位已不可用');
  expect(updated).toContain('[外部](https://example.invalid/page' + root + ')');
  expect(updated).toContain('[编码](&#35;doc/' + target.id + ')');
  expect(updated).toContain(sample);
  expect(text(files, history)).toContain('验证原句。');
  expect(text(files, history)).not.toContain('完全替换。');
  expect(text(files, current(files, target.id))).toContain('完全替换。');
  expect(files.some(file => file.path === revision(target.id, 99))).toBe(false);
});

test('every section and cited paragraph is a real outline link across arbitrary starting and skipped levels', () => {
  const { add, docs, render } = fixture();
  const targets = [];
  for (const first of [1, 2, 3, 4, 5, 6]) {
    const levels = [first, 6, 2, 5, 6, 3, 3, 1, 5];
    const source = levels.map((depth, i) => '#'.repeat(depth) + ' 验证范围 ' + i + '\n\n记录 ' + i).join('\n\n');
    const page = add('报告 ' + first, source);
    const { anchors } = docs.references(owner, page.id);
    expect(anchors).toHaveLength(levels.length * 2);
    targets.push({ id: page.id, anchors });
    add('引用 ' + first, anchors.filter(anchor => anchor.kind === 'paragraph').flatMap(anchor =>
      ['', '/revisions/1'].map(pin => '[记录](#doc/' + page.id + pin + '/anchors/' + anchor.id + ')')).join('\n\n'));
    docs.write(owner, page.id, { ...stamp(1), title: '订正 ' + first });
  }
  const files = render();
  for (const { id, anchors } of targets) {
    for (const path of [current(files, id), revision(id, 1)]) {
      const outline = text(files, path).split('\n\n## 目录\n\n')[1]!.split('\n\n## 正文\n\n')[0]!;
      const nodes = parseMarkdown(outline).children.reverse();
      const destinations = [];
      while (nodes.length) {
        const node = nodes.pop()!;
        if (node.type === 'link') destinations.push(node.url);
        if ('children' in node) nodes.push(...node.children.toReversed());
      }
      expect(destinations).toEqual(anchors.map(anchor => '#prism-' + anchor.id));
    }
  }
  checkLinks(files);
});

test('a fixed report follows transitive historical references once even in cycles', () => {
  const { add, docs, render } = fixture();
  const one = add('A', '未引用的历史');
  const two = add('B', '[A](#doc/' + one.id + '/revisions/2)');
  docs.write(owner, one.id, { ...stamp(1), markdown: '[B](#doc/' + two.id + '/revisions/1)' });
  docs.write(owner, one.id, { ...stamp(2), markdown: 'A 最新版' });
  docs.write(owner, two.id, { ...stamp(1), markdown: 'B 最新版' });
  add('报告', '[原记录](#doc/' + one.id + '/revisions/2)');
  const files = render();
  expect(files.filter(file => file.path.startsWith('history/'))).toHaveLength(2);
  expect(text(files, revision(one.id, 2))).toContain('[B](../' + two.id + '/v1.md)');
  expect(text(files, revision(two.id, 1))).toContain('[A](../' + one.id + '/v2.md)');
  expect(JSON.stringify(files)).not.toContain('未引用的历史');
  checkLinks(files);
});

test('incremental export and related search follow pins removed from the head and brought back by restore', async () => {
  const { docs, upload, store, render } = fixture();
  const source = docs.sources.write(owner, null, {
    ...stamp(), title: '资料', text: '第一份原文', uploadIds: [upload('原始依据.txt', 'source')],
  });
  const sourceFile = docs.sources.read(owner, source.id).attachments[0]!;
  const citation = { sourceId: source.id, snapshot: 1, locator: 'p.1', quote: '原文' };
  const doc = docs.write(owner, null, { ...stamp(), title: '审查', citation, uploadIds: [upload('记录.txt')] });
  const documentFile = doc.attachments![0]!;
  const check = async (cited: boolean) => {
    const files = markdownExport(store, owner, undefined, 'incremental');
    expect(files).toEqual(render());
    checkLinks(files);
    for (const file of [sourceFile, documentFile]) {
      expect(files.some(({ content }) => typeof content !== 'string' && content.id === file.id)).toBe(cited);
    }
    const related = await docs.discovery.run(owner, { related: { kind: 'source', id: source.id } });
    expect(related.items.map(item => item.id)).toEqual(cited ? [doc.id] : []);
  };
  await check(true);
  docs.sources.write(owner, source.id, { ...stamp(1), title: '修订', text: '第二份原文',
    removeAttachmentIds: [sourceFile.id] });
  await check(true);
  docs.write(owner, doc.id, { ...stamp(1), removeAttachmentIds: [documentFile.id],
    removeCitation: { index: 0, expected: citation } });
  await check(false);
  docs.restore(owner, doc.id, { ...stamp(2), sourceVersion: 1 });
  await check(true);
});

test('fixed citations retain old source text, provenance and logical attachments after a restore', () => {
  const { add, docs, upload, render, store } = fixture();
  const doc = add('复盘', '第一稿');
  const quote = '原始结论。\r\n```\r\n<img src="x">';
  const original = docs.sources.write(owner, null, {
    ...stamp(), title: '原文', author: '研究组', published: '2026-01', url: 'https://example.invalid/paper',
    text: '仅测试机 A：' + quote, documentId: doc.id, documentVersion: 1, uploadIds: [upload('CON.tar.gz')],
  });
  docs.write(owner, doc.id, {
    ...stamp(1), markdown: '第二稿', uploadIds: [upload('CON.tar.gz'), upload('图#1.PDF')],
    citation: { sourceId: original.id, snapshot: 1, locator: '第 12 页', quote },
  });
  docs.restore(owner, doc.id, { ...stamp(2), sourceVersion: 1, reason: '恢复初稿' });
  docs.sources.write(owner, original.id, {
    ...stamp(1), title: '修正版', text: '仅测试机 B 确认。', uploadIds: [upload('新增.txt', 'new')],
  });
  const independent = docs.sources.write(owner, null, { ...stamp(), title: '修正版', text: '独立资料' });
  const review = add('查证', '[复盘](#doc/' + doc.id + '/revisions/2)\n\n[资料](#source/' + original.id + '/snapshots/1)');
  const files = render();
  const pinned = text(files, revision(doc.id, 2));
  expect(pinned).toContain('第 12 页');
  expect(pinned).toContain('````text\n' + quote + '\n````');
  expect(pinned).toContain('../../sources/' + original.id + '/v1.md');
  expect(text(files, current(files, review.id))).toContain('[资料](../' + snapshot(original.id, 1) + ')');
  const originalText = text(files, snapshot(original.id, 1));
  for (const expected of ['研究组', '2026-01', 'https://example.invalid/paper', quote, '## 反向链接']) {
    expect(originalText).toContain(expected);
  }
  expect(originalText).not.toContain('仅测试机 B');
  expect(originalText).not.toContain('新增.txt');
  expect(text(files, current(files, original.id))).toContain('仅测试机 B 确认。');
  expect(text(files, current(files, independent.id))).toContain('独立资料');
  const active = text(files, current(files, doc.id));
  expect(active).toContain('恢复自 v1 · 恢复初稿');
  expect(active).toContain('## 关联资料');
  expect(active).not.toContain('## 附件');
  expect(active).not.toContain(quote);
  const filesOnly = files.filter(item => typeof item.content !== 'string');
  expect(filesOnly).toHaveLength(4);
  expect(filesOnly.filter(item => item.path.endsWith('.tar.gz'))).toHaveLength(2);
  expect(filesOnly.some(item => item.path.endsWith('.PDF'))).toBe(true);
  for (const { path, content } of filesOnly) {
    if (typeof content === 'string') throw new Error('Expected an attachment descriptor.');
    expect(path).toContain(content.id);
    expect(content).toEqual(store.attachments.get(store.library(owner)!, content.id)!.file);
    expect([pinned, originalText, text(files, current(files, original.id))].join(' ')).toContain(content.sha256);
  }
  checkLinks(files);

  const missing = markdownExport({ ...store, sources: { ...store.sources, get: (library, id, version) =>
    version === 1 ? undefined : store.sources.get(library, id, version) } }, owner);
  expect(text(missing, revision(doc.id, 2))).toContain('快照 v1 不可用');
  expect(text(missing, current(missing, review.id))).toContain('[资料](#prism-unavailable)');
  expect(missing.some(item => item.path === snapshot(original.id, 1))).toBe(false);
});

test('trash, private configuration, credentials and unrelated history never enter the owner copy', () => {
  const { add, docs, store, agents, upload, trash, render } = fixture();
  const root = add('回收的父文档');
  const child = docs.write(owner, null, {
    ...stamp(), title: '回收的子文档', markdown: '回收内容', parentId: root.id, uploadIds: [upload('私有文件.csv')],
  });
  const note = add('报告', '[此前采用的依据](#doc/' + child.id + '/revisions/1)');
  const grant = agents.create(owner, { name: '内部授权名称', rootId: note.id });
  const actor = agents.authenticate(grant.apiKey);
  const template = docs.templates.write(owner, null, {
    ...stamp(), name: '内部模板', description: '模板说明', fields: [], markdown: '模板样例', agentIds: [grant.connection.id],
  });
  docs.skills.write(owner, null, {
    ...stamp(), name: '配置', description: '用途', body: '内部专用规则', action: 'publish', agentIds: [grant.connection.id],
  });
  const source = docs.sources.write(owner, null, {
    ...stamp(), title: '保留的资料', text: '仍可查看', documentId: child.id, documentVersion: 1,
  });
  trash(root.id, 'trash');
  const files = render();
  expect(text(files, current(files, note.id))).toContain('[此前采用的依据](#prism-unavailable)');
  expect(text(files, current(files, source.id))).toContain('仍可查看');
  const copy = JSON.stringify(files);
  for (const hidden of [root.id, child.id, '回收内容', '私有文件.csv', '内部授权名称', grant.apiKey, grant.connection.id,
    '内部专用规则', template.id, '模板说明', '模板样例', 'synthetic-credential']) expect(copy.includes(hidden)).toBe(false);
  expect(() => markdownExport(store, 'outside')).toThrow('missing');
  expect(() => markdownExport(store, actor as unknown as string)).toThrow('forbidden');
  checkLinks(files);
  trash(root.id, 'restore');
  const restored = render();
  expect(text(restored, revision(child.id, 1))).toContain('回收内容');
  expect(restored.some(file => file.path.endsWith('.csv'))).toBe(true);
  checkLinks(restored);
});

test('pagination and very deep titles retain all items within a bounded relative path', () => {
  const { docs, add, render } = fixture();
  expect(render().map(file => file.path)).toEqual(['index.md']);
  for (let i = 0; i < 101; i++) {
    add('顶层文档 ' + i);
    docs.sources.write(owner, null, { ...stamp(), title: '独立资料', text: '记录 ' + i });
  }
  let parent: string | undefined;
  for (let i = 0; i < 36; i++) parent = add('深层目录'.repeat(40), '', parent).id;
  const files = render();
  expect(files).toHaveLength(1 + 101 + 101 + 36);
  expect(files.some(file => file.path.startsWith('documents/_deep/'))).toBe(true);
  for (const item of files) expect(Buffer.byteLength(item.path)).toBeLessThanOrEqual(640);
  expect(text(files, current(files, parent!))).toContain('当前父文档');
  checkLinks(files);
});

test('batched export keeps breadth-first manifest order and linked source order without per-item empty lookups', () => {
  const { add, docs, store, render } = fixture();
  const first = add('甲 目录');
  const child = add('甲 项目', '## 分节', first.id);
  const second = add('甲 目录');
  const nested = add('记录', '[同页](#doc/' + child.id + ')', child.id);
  const sibling = add('甲 项目', '[另一目录](#doc/' + nested.id + ')', second.id);
  const ids = ['甲', '乙', '丙'].map(title => docs.sources.write(owner, null, {
    ...stamp(), documentId: child.id, documentVersion: 1, title, text: title,
  }).id).sort();
  const heads = vi.spyOn(store.delivery, 'documentHeads');
  const materials = vi.spyOn(store.delivery, 'sourceHeads');
  const empty = [vi.spyOn(store, 'history'), vi.spyOn(store.sources, 'sourceIds'),
    vi.spyOn(store.sources, 'citations'), vi.spyOn(store.attachments, 'list')];
  const files = render();
  expect(heads).toHaveBeenCalledOnce();
  expect(materials).toHaveBeenCalledOnce();
  for (const lookup of empty) expect(lookup).not.toHaveBeenCalled();
  const order = [first.id, second.id, child.id, sibling.id, nested.id, ...ids];
  expect(files.map(file => file.path)).toEqual(['index.md', ...order.map(id => current(files, id))]);
  const links = text(files, current(files, child.id)).split('## 关联资料\n\n')[1]!.split('\n\n')[0]!;
  expect(links.match(/[a-f0-9-]{36}(?=\.md\))/g)).toEqual(ids);
  checkLinks(files);
});

test('cached current revisions match full export through confirmations, links, moves and origin changes', () => {
  const { add, docs, store, trash } = fixture();
  const origin = 'https://local.example.invalid';
  const target = add('Original', 'body');
  const note = add('Report', '[live](' + origin + '/#doc/' + target.id + ')');
  const parent = add('Project');
  const source = docs.sources.write(owner, null, { ...stamp(), title: 'Material', text: 'proof' });
  const reads = vi.spyOn(store, 'read');
  const snapshots = vi.spyOn(store.sources, 'get');
  const compare = (expectedDocuments: number, expectedSources: number, address = origin) => {
    reads.mockClear();
    snapshots.mockClear();
    const files = markdownExport(store, owner, address, 'incremental');
    expect(reads).toHaveBeenCalledTimes(expectedDocuments);
    expect(snapshots).toHaveBeenCalledTimes(expectedSources);
    expect(files).toEqual(markdownExport(store, owner, address));
    return files;
  };
  compare(3, 1);
  compare(0, 0);
  docs.reviews.confirm(owner, note.id, stamp(1));
  const confirmation = compare(0, 0);
  expect(text(confirmation, current(confirmation, note.id))).toContain('confirmedAt');
  const { baseVersion, treeVersion, previewToken } = docs.tree.preview(owner, target.id, { parentId: parent.id });
  docs.tree.apply(owner, target.id, 'move', {
    ...stamp(baseVersion), parentId: parent.id, treeVersion, previewToken, acceptExpansion: false,
  });
  compare(0, 0);
  const linked = docs.sources.linked(owner, target.id);
  docs.sources.associate(owner, target.id, {
    ...stamp(linked.baseVersion), sourceId: source.id, linked: true, sourceVersion: linked.sourceVersion,
  });
  compare(0, 0);
  docs.write(owner, parent.id, { ...stamp(1), title: 'Renamed' });
  docs.sources.write(owner, source.id, { ...stamp(1), title: 'Revised', text: 'new proof' });
  compare(1, 1);
  trash(parent.id, 'trash');
  compare(0, 0);
  trash(parent.id, 'restore');
  compare(2, 0);
  compare(3, 1, 'https://other.example.invalid');
});

test('an export inside a rolled-back write cannot seed the cache for a later revision with the same number', () => {
  const { add, docs, store, render } = fixture();
  const library = store.library(owner)!;
  const note = add('Note', 'first');
  const source = docs.sources.write(owner, null, { ...stamp(), title: 'Paper', text: 'first' });
  expect(() => store.transaction(() => {
    store.append(library, { ...store.read(library, note.id)!, version: 2, markdown: 'discarded note' },
      randomUUID(), 'synthetic', owner, null);
    store.sources.append(library, { ...store.sources.get(library, source.id)!, version: 2, text: 'discarded source' },
      'synthetic', owner, null);
    const preview = markdownExport(store, owner, undefined, 'audit');
    expect(text(preview, current(preview, note.id))).toContain('discarded note');
    expect(text(preview, current(preview, source.id))).toContain('discarded source');
    throw new Error('cancel preview');
  })).toThrow('cancel preview');
  docs.write(owner, note.id, { ...stamp(1), markdown: 'committed note' });
  docs.sources.write(owner, source.id, { ...stamp(1), title: 'Paper', text: 'committed source' });
  expect(markdownExport(store, owner, undefined, 'incremental')).toEqual(render());
});
