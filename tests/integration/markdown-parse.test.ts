import { expect, test } from 'vitest';
import { analyzeMarkdown, insertMarkdownLink, parseMarkdown } from '../../packages/markdown/src/parse.js';

function replaceWithLink(source: string, selection: string) {
  const start = source.indexOf(selection);
  expect(start).toBeGreaterThanOrEqual(0);
  return insertMarkdownLink(source, { start, end: start + selection.length }, '[新链接](#doc/B)');
}

test.each([
  ['[依据][r]', '#doc/A', 'https://example.invalid/other'],
  ['[R][]', '#source/paper/snapshots/1', '#source/paper/snapshots/2'],
  ['![图片][R]', 'https://example.invalid/one', 'https://example.invalid/two'],
  ['![r]', '#doc/A', '#doc/B'],
  ['[r]', '#doc/A', '&#35;doc/A'],
])('replacing a definition cannot redirect %s from %s to %s', (reference, first, fallback) => {
  const selected = '[r]: ' + first;
  const second = '[R]: ' + fallback;
  for (const blocks of [[reference, selected, second], [selected, second, reference]]) {
    expect(replaceWithLink(blocks.join('\n\n'), selected)).toBeUndefined();
  }
});

test('an equal number of links to the same URL cannot hide a change of occurrence', () => {
  expect(replaceWithLink('`[隐藏](#doc/A)` [保留](#doc/A) `', '`')).toBeUndefined();
});

test('whole links and redundant definitions can be replaced while surrounding links retain their targets', () => {
  const source = '\uFEFF🍃[依据][r]\r\n\r\n旧文字 [外链](https://example.invalid/ref) [![图][R]](#source/a)'
    + '\n\n[r]: #doc/A\n\n[R]: #doc/A';
  for (const selection of ['旧文字', '[依据][r]', '[外链](https://example.invalid/ref)', '[r]: #doc/A', '[R]: #doc/A']) {
    expect(replaceWithLink(source, selection)).toBe(source.replace(selection, '[新链接](#doc/B)'));
  }
});

test('Markdown positions slice the original UTF-16 string including a BOM, astral text and mixed endings', () => {
  const heading = '# **标题🍃** ##';
  const paragraph = '第一行 &amp; \\*  \r\n第二行\r第三行 [关联](#doc/id_1)  ';
  const source = '\uFEFF' + heading + '\r\n\r\n' + paragraph + '\n';
  const root = parseMarkdown(source);
  expect(root.position?.start.offset).toBe(0);
  expect(root.position?.end.offset).toBe(source.length);
  expect(root.children[0]?.position?.start).toEqual({ offset: 1, line: 1, column: 2 });
  const { anchors, links } = analyzeMarkdown(source);
  const start = source.indexOf(paragraph);
  expect(anchors).toEqual([
    { kind: 'section', start: 1, end: source.length, depth: 1, label: '标题🍃' },
    { kind: 'paragraph', start, end: start + paragraph.length, depth: 0, label: '第一行 & * 第二行 第三行 关联' },
  ]);
  expect(source.slice(links[0]!.start, links[0]!.end)).toBe('[关联](#doc/id_1)');
});

test('ATX and Setext sections include descendants and stop at the next peer or ancestor', () => {
  const start = '# 工程\n\n概览\n\n';
  const first = '复盘\r\n----\r\n\r\n';
  const nested = '#### 验证 `v2`\n\n> # 引文标题\n> 引文\n\n- [x] 结果\n\n';
  const second = '## 复盘\r\n\r\n';
  const next = '后续\n====\n\n未完';
  const source = start + first + nested + second + next;
  const { anchors } = analyzeMarkdown(source);
  const sections = anchors.filter(a => a.kind === 'section');
  expect(sections.map(a => [a.depth, a.label, source.slice(a.start, a.end)])).toEqual([
    [1, '工程', start + first + nested + second],
    [2, '复盘', first + nested],
    [4, '验证 v2', nested],
    [2, '复盘', second],
    [1, '后续', next],
  ]);
  expect(anchors.filter(a => a.kind === 'paragraph').map(a => source.slice(a.start, a.end)))
    .toEqual(['概览', '引文', '结果', '未完']);
});

test('raw blocks, definitions, fences, images and table syntax cannot create spurious document sections or links', () => {
  const source = [
    '<div>', '# hidden', '[hidden](#doc/html)', '</div>', '',
    '<!-- [hidden](#doc/comment) -->', '',
    '~~~markdown', '# hidden', '[hidden](#doc/fenced)', '~~~', '',
    '    # hidden', '    [hidden](#doc/indented)', '',
    '`[hidden](#doc/inline)`', '',
    '![hidden](#doc/picture)', '', '![hidden][unused]', '',
    '[unused]: #doc/unused', '',
    '| 原因 | 依据 |', '| --- | --- |', '| A | [来源](#doc/report/anchors/part-1) |', '',
    '未知语法 {{unknown}} 和 `[示例](#doc/code)`。',
  ].join('\n');
  expect(parseMarkdown(source).children.some(node => node.type === 'table')).toBe(true);
  const { anchors, links } = analyzeMarkdown(source);
  expect(anchors.map(a => source.slice(a.start, a.end))).toEqual(['未知语法 {{unknown}} 和 `[示例](#doc/code)`。']);
  expect(links).toHaveLength(1);
  expect(links[0]).toMatchObject({ documentId: 'report', anchorId: 'part-1' });
  expect(source.slice(links[0]!.start, links[0]!.end)).toBe('[来源](#doc/report/anchors/part-1)');
});

test('same-name links resolve by exact ID and references point to their occurrences, not their definitions', () => {
  const occurrences = [
    '[同名](#doc/A)', '[同名](<#doc/B/revisions/3> "旧版")',
    '[同名][Review]', '[review][]', '[REVIEW]', '[*同名*](#doc/A/anchors/conclusion)',
  ];
  const source = [
    occurrences.join(' '), '', '[ignored][outside] ![image][review]', '',
    '[review]: #doc/A/revisions/2/anchors/check_1', '[REVIEW]: #doc/wrong',
    '[outside]: https://example.invalid/', '[outside]: #doc/wrong',
  ].join('\r\n');
  const { links } = analyzeMarkdown(source);
  expect(links.map(link => source.slice(link.start, link.end))).toEqual(occurrences);
  const fixed = { documentId: 'A', version: 2, anchorId: 'check_1' };
  expect(links.map(({ documentId, version, anchorId }) => ({
    documentId, ...(version && { version }), ...(anchorId && { anchorId }),
  }))).toEqual([
    { documentId: 'A' }, { documentId: 'B', version: 3 }, fixed, fixed, fixed,
    { documentId: 'A', anchorId: 'conclusion' },
  ]);
});

test('noncanonical destinations, disguised fragments and unrelated labels are not internal targets', () => {
  const invalid = [
    'https://example.invalid/#doc/elsewhere', 'javascript:#doc/script', '//example.invalid/#doc/other',
    '#doc/', '#doc/id/', '#doc/id?x', '#doc/id#fragment', '#doc/id/extra', '#doc/../id', '#doc/a%2Fb',
    '#doc/id/revisions/0', '#doc/id/revisions/-1', '#doc/id/revisions/01', '#doc/id/revisions/2.0',
    '#doc/id/revisions/9007199254740992', '#doc/id/anchors/a/revisions/3', '#doc/id/anchors/',
    '#doc/' + 'a'.repeat(129), '#doc/id/anchors/' + 'z'.repeat(129),
    '&#35;doc/encoded', '\\#doc/escaped', '#doc/id&#47;anchors/a', '#doc/id\\/anchors/a',
  ];
  const source = [
    ...invalid.map(url => '[#doc/label](' + url + ' "#doc/title")'),
    '#doc/not-a-link', '<a href="#doc/html">原文</a>', '\\[escaped](#doc/ignored)',
    '[ref][encoded]', '[encoded]: &#35;doc/encoded',
  ].join('\n\n');
  expect(analyzeMarkdown(source).links).toEqual([]);
  expect(analyzeMarkdown('')).toEqual({ anchors: [], links: [], sourceLinks: [] });
});

test('source links require canonical literal destinations, including definitions and autolinks', () => {
  const origin = 'https://prism.example.invalid';
  const path = '#source/paper/snapshots/1';
  const full = origin + '/' + path;
  const valid = ['[paper](' + path + ')', '[paper][v1]', full, '<' + full + '>'];
  const source = [...valid, '[v1]: ' + full, '[encoded](&#35;source/paper/snapshots/1)',
    '[escaped](\\#source/paper)', '[other](https://other.invalid/' + path + ')', '`' + full + '`',
    '[not a version](#source/paper/snapshots/9007199254740992)'].join('\n\n');
  const { links, sourceLinks } = analyzeMarkdown(source, origin);
  expect(links).toEqual([]);
  expect(sourceLinks.map(item => item.sourcePath)).toEqual(valid.map(() => path));
  expect(sourceLinks.map(item => source.slice(item.start, item.end))).toEqual(valid);
});

test('many repeated headings and one large source keep labels bounded without shortening anchor spans', () => {
  const fragment = '## 检查\n\n[记录][r]\n\n';
  const total = 1200;
  const tail = '🍃'.repeat(100000);
  const source = fragment.repeat(total) + '[r]: #doc/report\n\n' + tail;
  const { anchors, links } = analyzeMarkdown(source);
  expect(links).toHaveLength(total);
  expect(links.every(link => link.documentId === 'report')).toBe(true);
  expect(anchors).toHaveLength(2 * total + 1);
  expect(anchors[0]?.end).toBe(fragment.length);
  expect(anchors.at(-1)).toMatchObject({ label: '🍃'.repeat(120), end: source.length });
  expect(source.slice(anchors.at(-1)!.start)).toBe(tail);
});
