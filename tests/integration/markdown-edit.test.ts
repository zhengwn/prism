import { expect, test } from 'vitest';
import { createTextHistory, editText, projectText, sourceOffset } from '../../packages/markdown/src/edit.js';

test('the textarea projection maps UTF-16 boundaries without splitting CRLF', () => {
  const source = '\r\n🌱\r甲\n\r\n\r';
  const value = '\n🌱\n甲\n\n\n';
  expect(projectText(source)).toBe(value);
  expect(Array.from({ length: value.length + 1 }, (_, i) => sourceOffset(source, i)))
    .toEqual([0, 2, 3, 4, 5, 6, 7, 9, 10]);
  expect(sourceOffset(source, -1)).toBe(0);
  expect(sourceOffset(source, 100)).toBe(source.length);
  expect(sourceOffset('', 1)).toBe(0);
});

test('unchanged source and edits in one line retain all other Markdown and trailing whitespace', () => {
  const source = '## 甲  \r\n\r\n\t- 😀 e\u0301\n  原文  \r---\n\n~~~ts\r\nx  \r\n~~~\r';
  expect(editText(source, projectText(source))).toBe(source);
  expect(editText(source, projectText(source).replace('原文', '修订📝'))).toBe(source.replace('原文', '修订📝'));
  expect(editText(source, projectText(source).replace('😀', '😎'))).toBe(source.replace('😀', '😎'));
  expect(editText(source, '')).toBe('');
  expect(editText('', '新建\n')).toBe('新建\n');
});

test('a projected selection disambiguates inserting and removing repeated lines and blank lines', () => {
  const lines = 'A\r\nA\nA\r';
  expect(editText(lines, 'A\nA\n', { start: 0, end: 2 })).toBe('A\nA\r');
  expect(editText(lines, 'A\nA\n', { start: 2, end: 4 })).toBe('A\r\nA\r');
  expect(editText(lines, 'A\nA\n', { start: 4, end: 6 })).toBe('A\r\nA\n');
  const blanks = 'a\r\n\nb';
  expect(editText(blanks, 'a\nb', { start: 2, end: 2 })).toBe('a\nb');
  expect(editText(blanks, 'a\nb', { start: 2, end: 3 })).toBe('a\r\nb');
  expect(editText(blanks, 'a\n\n\nb', { start: 1, end: 1 })).toBe('a\r\n\r\n\nb');
  expect(editText(blanks, 'a\n\n\nb', { start: 3, end: 3 })).toBe('a\r\n\n\nb');
  expect(editText(blanks, 'a\nb', { start: 99, end: 100 })).toBe(editText(blanks, 'a\nb'));
});

test('new breaks follow the nearest local line ending at the beginning, in a line and at the end', () => {
  const source = '甲\r\nabcdef\n乙\r末尾';
  expect(editText(source, '\n甲\nabcdef\n乙\n末尾')).toBe('\r\n' + source);
  expect(editText(source, '甲\na\nbcdef\n乙\n末尾')).toBe('甲\r\na\r\nbcdef\n乙\r末尾');
  expect(editText(source, '甲\nabcde\nf\n乙\n末尾')).toBe('甲\r\nabcde\nf\n乙\r末尾');
  expect(editText(source, '甲\nabcdef\n乙\n末尾\n')).toBe(source + '\r');
  expect(editText('甲\n乙', '甲\n乙\n丙')).toBe('甲\n乙\n丙');
});

test('multi-line replacements reuse original endings in order and preserve the surrounding source', () => {
  expect(editText('a\r\nb\nc\rd', 'A\nB\nC\nD')).toBe('A\r\nB\nC\rD');
  const source = '标题  \r\n旧段\n正文\r末尾  \r\n';
  const paste = '标题  \n新段\n新正文\n说明\n末尾  \n';
  expect(editText(source, paste)).toBe('标题  \r\n新段\n新正文\n说明\r末尾  \r\n');
  expect(editText(source, '标题  \n末尾  \n')).toBe('标题  \r\n末尾  \r\n');
});

test('a lone CR next to a formerly separate LF still projects as two line breaks', () => {
  const source = 'a\rb\nc';
  expect(editText(source, 'a\n\nc')).toBe('a\r\n\nc');
  expect(projectText(editText(source, 'A\n\nC'))).toBe('A\n\nC');
  expect(editText('x\r\nz', 'x\n\nz')).toBe('x\r\n\r\nz');
});

test('every single-range edit on mixed samples round-trips and keeps the untouched raw edges', () => {
  for (const source of ['a\rb\nc', '\r\n\n\r\r\n', 'a\r\na\na\r', '甲🌱\r\n  \n乙']) {
    const before = projectText(source);
    const offsets = [0];
    for (const char of before) offsets.push(offsets.at(-1)! + char.length);
    for (const start of offsets) for (const end of offsets) {
      if (end < start) continue;
      const left = source.slice(0, sourceOffset(source, start));
      const right = source.slice(sourceOffset(source, end));
      for (const text of ['', '\n', '\n\n', 'a\n', '\na', '🌱\n\t x  ']) {
        const value = before.slice(0, start) + text + before.slice(end);
        const result = editText(source, value, { start, end });
        expect(projectText(result)).toBe(value);
        expect(result.startsWith(left) && result.endsWith(right)).toBe(true);
      }
    }
  }
});

test('large single lines and pasted runs of newlines retain their exact source boundaries', () => {
  const line = 'x'.repeat(512 * 1024 - 16);
  expect(editText(line + '\r\n尾', line + '😀\n尾')).toBe(line + '😀\r\n尾');
  const breaks = '\r\n'.repeat(128 * 1024);
  const paste = 'A\n'.repeat(128 * 1024) + 'B';
  expect(editText(breaks + '尾', paste)).toBe('A\r\n'.repeat(128 * 1024) + 'B');
});

test('one browser undo or redo can span several inputs, including an IME composition', () => {
  const edit = createTextHistory();
  const source = '首段\r\nA\n尾\r';
  let next = edit(source, 'A\n尾\n', { start: 0, end: 3 });
  next = edit(next, 'xinA\n尾\n', undefined, 'insertCompositionText');
  next = edit(next, '新A\n尾\n', undefined, 'insertCompositionText');
  expect(next).toBe('新A\n尾\r');
  const restored = edit(next, projectText(source), { start: 4, end: 4 }, 'historyUndo');
  expect(restored).toBe(source);
  expect(edit(restored, projectText(next), undefined, 'historyRedo')).toBe(next);
  expect(edit(next, 'A\n尾\n', undefined, 'historyUndo')).toBe('A\n尾\r');
  expect(edit('A\n尾\r', projectText(source), undefined, 'historyUndo')).toBe(source);
});

test('text history never reuses old raw endings for an unrelated draft or an abandoned redo', () => {
  const edit = createTextHistory();
  const source = 'A\r\nA\nA\r';
  const first = edit(source, 'A\nA\n', { start: 0, end: 2 });
  expect(edit(first, projectText(source), undefined, 'historyUndo')).toBe(source);
  const last = edit(source, 'A\nA\n', { start: 4, end: 6 });
  expect(last).toBe('A\r\nA\n');
  expect(edit(last, projectText(source), undefined, 'historyUndo')).toBe(source);
  expect(edit(source, 'A\nA\n', undefined, 'historyRedo')).toBe(last);
  expect(edit('A\nA\n', projectText(source), undefined, 'historyUndo')).toBe('A\nA\nA\n');
});

test('the restored selection distinguishes identical LF projections within a native undo group', () => {
  const edit = createTextHistory();
  const caret = (start: number, end = start) => ({ start, end });
  const original = 'A\r\nA\n';
  let text = edit(original, 'AA\n', caret(0, 2), 'insertText', caret(1));
  text = edit(text, 'A\nA\n', caret(1), 'insertLineBreak', caret(2));
  expect(text).toBe('A\nA\n');
  text = edit(text, 'A\nZA\n', caret(2), 'insertText', caret(3));
  expect(edit(text, 'A\nA\n', caret(3), 'historyUndo', caret(0, 2))).toBe(original);
  expect(edit(original, 'A\nZA\n', caret(0, 2), 'historyRedo', caret(3))).toBe(text);
  expect(edit(text, 'A\nA\n', caret(3), 'historyUndo', caret(2))).toBe('A\nA\n');
});

test('undo restores a lone CR alongside an LF after deleting their separator', () => {
  const edit = createTextHistory();
  const source = 'a\rb\nc';
  const joined = edit(source, 'a\n\nc', { start: 2, end: 3 });
  expect(joined).toBe('a\r\n\nc');
  expect(edit(joined, projectText(source), undefined, 'historyUndo')).toBe(source);
  expect(edit(source, projectText(joined), undefined, 'historyRedo')).toBe(joined);
});

test('a native undo outside the retained edits still uses the browser text and ignores the current caret', () => {
  const edit = createTextHistory();
  const source = 'A\r\nA\nA\n';
  let next = edit(source, projectText(source) + 'A\n', { start: 6, end: 6 });
  for (let i = 0; i < 300; i++) next = edit(next, projectText(next) + 'x');
  expect(edit(next, projectText(source), { start: 0, end: 0 }, 'historyUndo')).toBe(source);
});
