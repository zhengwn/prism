import { expect, test } from 'vitest';
import { diffMarkdown, rawLines } from '../../apps/web/src/documents/diff.js';

function lines(before: string, after: string) {
  const diff = diffMarkdown(before, after);
  if (diff.kind !== 'lines') throw new Error('Expected a line comparison');
  for (const side of ['before', 'after'] as const) {
    const rows = diff.rows.filter(row => row[side] !== null);
    expect(rows.map(row => row.raw).join('')).toBe(side === 'before' ? before : after);
    expect(rows.map(row => row[side])).toEqual(rows.map((_, i) => i + 1));
  }
  return diff;
}

test('unchanged lines keep both numbers and edits preserve Markdown as plain source', () => {
  const before = '# Atlas\n\n- [ ] 待验证\n\n`v1`';
  const after = '# Atlas\n\n- [x] 已验证\n<img src="/test">\n\n`v1`';
  const diff = lines(before, after);
  expect(diff.removed).toBe(1);
  expect(diff.added).toBe(2);
  expect(diff.rows).toEqual([
    { before: 1, after: 1, raw: '# Atlas\n' },
    { before: 2, after: 2, raw: '\n' },
    { before: 3, after: null, raw: '- [ ] 待验证\n' },
    { before: null, after: 3, raw: '- [x] 已验证\n' },
    { before: null, after: 4, raw: '<img src="/test">\n' },
    { before: 4, after: 5, raw: '\n' },
    { before: 5, after: 6, raw: '`v1`' },
  ]);
  expect(lines(after, before)).toMatchObject({ removed: 2, added: 1 });
});

test('empty source, mixed line endings, trailing spaces and final newlines stay distinguishable', () => {
  expect(diffMarkdown('', '')).toEqual({ kind: 'equal' });
  expect(diffMarkdown('x\n', 'x\n')).toEqual({ kind: 'equal' });
  expect(rawLines('')).toEqual([]);
  expect(rawLines('a\r\nb\r\r\n\nend')).toEqual(['a\r\n', 'b\r', '\r\n', '\n', 'end']);
  expect(lines('', '\n')).toMatchObject({ added: 1, removed: 0 });
  expect(lines('  \r\n', '')).toMatchObject({ added: 0, removed: 1 });
  for (const [from, to] of [['abc\r\n', 'abc\n'], ['abc', 'abc\n'], ['a \n', 'a\n']] as const) {
    expect(lines(from, to)).toMatchObject({ added: 1, removed: 1 });
  }
  expect(lines('a\na\nb\n', 'a\nb\na\n')).toMatchObject({ added: 1, removed: 1 });
});

test('bounded LCS switches to complete, line-numbered source blocks at the budget', () => {
  expect(lines('a\n'.repeat(384), 'b\n'.repeat(384)).rows).toHaveLength(768);
  const diff = diffMarkdown('x\n'.repeat(385), '');
  if (diff.kind !== 'source') throw new Error('Expected paged source');
  expect(diff.left.map(page => page.firstLine)).toEqual([1, 97, 193, 289, 385]);
  expect(diff.right).toEqual([]);
});

test('maximum size single-line and all-newline documents round-trip without an unbounded row array', () => {
  const before = '\n'.repeat(512 * 1024);
  const after = 'a'.repeat(16383) + '🍃' + 'b'.repeat(16383) + '\r\n' + 'c'.repeat(480000);
  const diff = diffMarkdown(before, after);
  if (diff.kind !== 'source') throw new Error('Expected paged source');
  expect(diff.left.map(page => page.source).join('')).toBe(before);
  expect(diff.right.map(page => page.source).join('')).toBe(after);
  expect(diff.left.at(-1)?.firstLine).toBe(524257);
  expect(diff.left.every(page => page.source.length <= 96 && !page.continues)).toBe(true);
  expect(diff.right.every(page => page.source.length <= 16385 && !/\p{Cs}/u.test(page.source))).toBe(true);
  expect(diff.right[0]?.source.endsWith('🍃')).toBe(true);
  expect(diff.right[0]?.continues).toBe(true);
  expect(diff.right[1]?.firstLine).toBe(1);
  expect(diff.right[1]?.source.endsWith('\r\n')).toBe(true);
  expect(diff.right[2]?.firstLine).toBe(2);
  expect(diff.right.at(-1)?.continues).toBe(false);
});
