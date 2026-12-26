/** Textarea values normalize line endings, while selections count UTF-16 code units. */
export function projectText(source: string): string {
  return source.replace(/\r\n?/g, '\n');
}

export function sourceOffset(source: string, projectedOffset: number): number {
  if (!(projectedOffset > 0)) return 0;
  let offset = Math.trunc(projectedOffset);
  if (offset >= source.length) return source.length;
  // Only CRLF takes one more code unit in the source than in the projection.
  for (let i = source.indexOf('\r\n'); i !== -1 && i < offset; i = source.indexOf('\r\n', i + 2)) {
    offset++;
  }
  return Math.min(offset, source.length);
}

type Selection = { start: number; end: number };

function range(before: string, after: string, selection?: Selection) {
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start++;
  let tail = 0;
  while (tail < shorter && before[before.length - tail - 1] === after[after.length - tail - 1]) tail++;
  // Repeated text may allow several equally small insertions or deletions.
  if (start + tail > shorter) {
    if (selection && Number.isInteger(selection.start) && Number.isInteger(selection.end)
        && selection.start >= 0 && selection.start <= selection.end && selection.end <= before.length) {
      const removed = before.length - shorter;
      // A collapsed caret alone cannot distinguish Backspace from Delete. Prefer Backspace.
      const anchor = selection.start === selection.end ? selection.start - removed : selection.start;
      start = Math.max(shorter - tail, Math.min(start, anchor));
    }
    tail = shorter - start;
  }
  return { start, tail };
}

function nearbyEnding(source: string, start: number, end: number) {
  const previous = start ? Math.max(source.lastIndexOf('\r', start - 1), source.lastIndexOf('\n', start - 1)) : -1;
  const distance = source.slice(end).search(/[\r\n]/);
  if (previous >= 0 && (distance < 0 || start - previous - 1 <= distance)) {
    return source[previous] === '\n' && source[previous - 1] === '\r' ? '\r\n' : source[previous]!;
  }
  const next = end + distance;
  if (distance < 0 || source[next] === '\n') return '\n';
  return source[next + 1] === '\n' ? '\r\n' : '\r';
}

/** Apply one textarea change without normalizing untouched Markdown. */
export function editText(source: string, value: string, selection?: Selection): string {
  const after = projectText(value);
  if (!source.includes('\r')) return after;
  const before = projectText(source);
  if (before === after) return source;
  const { start, tail } = range(before, after, selection);
  const left = sourceOffset(source, start);
  const right = sourceOffset(source, before.length - tail);
  const parts = [source.slice(0, left)];
  function append(text: string) {
    if (!text) return;
    // Removing the text between a lone CR and an LF must leave two breaks.
    if (text[0] === '\n' && parts.at(-1)?.endsWith('\r')) parts.push('\n');
    parts.push(text);
  }
  let cursor = start;
  let original = left;
  const end = after.length - tail;
  let ending: string | undefined;
  for (let i = start; i < end; i++) {
    if (after[i] !== '\n') continue;
    append(after.slice(cursor, i));
    // Reuse replaced line endings in order. Extra lines follow the last local style.
    while (original < right && source[original] !== '\r' && source[original] !== '\n') original++;
    if (original < right) {
      ending = source.startsWith('\r\n', original) ? '\r\n' : source[original]!;
      original += ending.length;
    }
    ending ??= nearbyEnding(source, left, right);
    append(ending);
    cursor = i + 1;
  }
  append(after.slice(cursor, end));
  append(source.slice(right));
  return parts.join('');
}
