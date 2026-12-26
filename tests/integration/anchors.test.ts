import { expect, test } from 'vitest';
import { indexMarkdown } from '../../packages/markdown/src/anchors.js';
import { analyzeMarkdown } from '../../packages/markdown/src/parse.js';

function snapshot(source: string, version = 1, previous?: Parameters<typeof indexMarkdown>[2]) {
  const result = indexMarkdown(source, version, previous);
  const ids = result.anchors.map(a => a.id);
  expect(new Set(ids).size).toBe(ids.length);
  return { source, ...result, ids };
}

test('first IDs are deterministic, preserve exact source offsets and leave parsed links untouched', () => {
  const source = '\uFEFF## 标题🍃\r\n\r\n正文 [链接](#doc/target/revisions/2/anchors/a_1_section_0)\n';
  const original = snapshot(source);
  expect(original.ids).toEqual(['a_1_section_1', 'a_1_paragraph_' + source.indexOf('正文')]);
  const analysis = analyzeMarkdown(source);
  expect(original.links).toEqual(analysis.links);
  expect(original.anchors).toMatchObject(analysis.anchors);
  expect(snapshot(source)).toEqual(original);
  const copy = structuredClone(original);
  expect(snapshot(source, 2, original).anchors).toEqual(original.anchors);
  expect(original).toEqual(copy);
  expect(snapshot('', 3, original).anchors).toEqual([]);
  const empty = snapshot('', 4);
  expect(snapshot(source, 5, empty).ids).toEqual(['a_5_section_1', 'a_5_paragraph_' + source.indexOf('正文')]);
});

test('unchanged anchors move with their exact text, even when the section now has a different extent', () => {
  const original = snapshot('# 项目\r\n\r\n## Atlas\n\n一段\n\n## Boreal\r\r二段');
  const moved = snapshot('前言🍃\n\n# 项目\n\n## Boreal\r\r二段\n\n## Atlas\n\n一段\n\n附录', 2, original);
  expect(moved.ids.slice(1, -1)).toEqual([
    original.ids[0], original.ids[3], original.ids[4], original.ids[1], original.ids[2],
  ]);
  expect(moved.source.slice(moved.anchors[2]!.start, moved.anchors[2]!.end)).toBe('## Boreal\r\r二段\n\n');
  expect(moved.ids[0]).toBe('a_2_paragraph_0');
  expect(moved.ids.at(-1)).toBe('a_2_paragraph_' + moved.source.indexOf('附录'));
});

test('a heading rename with an intact body and isolated corrections retain their original identities', () => {
  const first = snapshot('# 旧标题\n\n仅验证了 A。\n\n分界\n\n原结论');
  const renamed = snapshot('# 新名称\n\n仅验证了 A。\n\n分界\n\n原结论', 2, first);
  expect(renamed.ids).toEqual(first.ids);
  const corrected = snapshot('# 新名称\n\n仅验证了测试机 B。\n\n分界\n\n原结论需要修正', 3, renamed);
  expect(corrected.ids).toEqual(first.ids);
  const revised = snapshot('已完成验证🍃', 5, snapshot('待验证🍃', 4));
  expect(revised.ids).toEqual(['a_4_paragraph_0']);
  const replaced = snapshot('无关陈述。', 6, snapshot('另一段话。', 5));
  expect(replaced.ids).toEqual(['a_6_paragraph_0']);
  const similar = snapshot('首次写入数据库。', 3, snapshot('首次启动要求补齐运行时。', 2));
  expect(similar.ids).toEqual(['a_3_paragraph_0']);
});

test('an insertion of the same title or paragraph creates ambiguity in both directions', () => {
  const first = snapshot('## 同名\n\n相同内容');
  const repeated = snapshot('## 同名\n\n相同内容\n\n## 同名\n\n相同内容', 2, first);
  expect(repeated.ids.every(id => id.startsWith('a_2_'))).toBe(true);
  expect(snapshot(repeated.source, 3, repeated).ids).toEqual(repeated.ids);
  const reduced = snapshot(first.source, 4, repeated);
  expect(reduced.ids.every(id => id.startsWith('a_4_'))).toBe(true);
  const changed = snapshot('## 同名\n\n相同内容\n\n## 同名修订\n\n相同内容修订', 5, repeated);
  expect(changed.ids.every(id => id.startsWith('a_5_'))).toBe(true);
});

test('splitting, merging, replacing a region or deleting adjacent paragraphs never retargets missing IDs', () => {
  const whole = snapshot('段前\n\n测试甲。测试乙。\n\n段后');
  const split = snapshot('段前\n\n测试甲。\n\n测试乙。\n\n段后', 2, whole);
  expect(split.ids).not.toContain(whole.ids[1]);
  expect(split.ids[0]).toBe(whole.ids[0]);
  expect(split.ids.at(-1)).toBe(whole.ids.at(-1));
  const merged = snapshot(whole.source, 3, split);
  expect(merged.ids[1]).toMatch(/^a_3_/);
  const removeFirst = snapshot('段前\n\n测试乙。\n\n段后', 3, split);
  expect(removeFirst.ids).toEqual([split.ids[0], split.ids[2], split.ids[3]]);
  const removeSecond = snapshot('段前\n\n测试甲。\n\n段后', 3, split);
  expect(removeSecond.ids).toEqual([split.ids[0], split.ids[1], split.ids[3]]);
  const bothChanged = snapshot('段前\n\n测试丙。\n\n测试丁。\n\n段后', 3, split);
  expect(bothChanged.ids.slice(1, 3).every(id => id.startsWith('a_3_'))).toBe(true);
});

test('full Setext headings and paragraphs sharing a truncated label remain distinct when rearranged', () => {
  const prefix = '🍃'.repeat(121);
  const left = prefix + '\n甲\r\n---\r\n\r\n' + prefix + '第一段';
  const right = prefix + '\n乙\r\n---\r\n\r\n' + prefix + '第二段';
  const first = snapshot(left + '\n\n' + right);
  expect(first.anchors.every(a => a.label === '🍃'.repeat(120))).toBe(true);
  const swapped = snapshot(right + '\n\n' + left, 2, first);
  expect(swapped.ids).toEqual([...first.ids.slice(2), ...first.ids.slice(0, 2)]);
});

test('fenced and raw HTML blocks never inherit IDs or prove continuity for a nearby edit', () => {
  const first = snapshot('# 标题\n\n原段落');
  for (const block of ['~~~md\n# 标题\n原段落\n~~~', '<div>\n# 标题\n原段落\n</div>']) {
    const changed = snapshot('# 标题\n\n' + block + '\n\n原段落已删除', 2, first);
    expect(changed.anchors).toHaveLength(2);
    expect(changed.ids[0]).toBe(first.ids[0]);
    expect(changed.ids[1]).not.toBe(first.ids[1]);
  }
});

test('a large reordering retains unique spans and does not construct a pairwise comparison matrix', () => {
  const blocks = Array.from({ length: 1500 }, (_, i) => '## Section ' + i + '\n\n' + '资料'.repeat(36) + i);
  const first = snapshot(blocks.join('\n\n'));
  const second = snapshot(blocks.reverse().join('\n\n'), 2, first);
  expect(second.ids).toHaveLength(3000);
  expect(second.ids.every((id, i) => id === first.ids[first.ids.length - 2 - i + 2 * (i % 2)])).toBe(true);
});
