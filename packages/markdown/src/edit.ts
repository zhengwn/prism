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

function replace(source: string, after: string, start: number, tail: number, left: number, right: number) {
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

type Edit = { start: number; before: string; after: string; beforeLength: number; afterLength: number };
const maxEdits = 256;
const maxHistoryUnits = 1024 * 1024;

function apply(source: string, value: string, selection: Selection | undefined, record?: (edit: Edit) => void) {
  const after = projectText(value);
  const mixed = source.includes('\r');
  if (!mixed && !record) return after;
  const before = mixed ? projectText(source) : source;
  if (before === after) return source;
  const { start, tail } = range(before, after, selection);
  const left = mixed ? sourceOffset(source, start) : start;
  const right = mixed ? sourceOffset(source, before.length - tail) : before.length - tail;
  const next = mixed ? replace(source, after, start, tail, left, right) : after;
  record?.({
    start: left, before: source.slice(left, right), after: next.slice(left, next.length - (source.length - right)),
    beforeLength: before.length, afterLength: after.length,
  });
  return next;
}

/** Apply one textarea change without normalizing untouched Markdown. */
export function editText(source: string, value: string, selection?: Selection): string {
  return apply(source, value, selection);
}

/** Mirror native undo groups using bounded raw edits. The browser owns the projected text and caret. */
export function createTextHistory() {
  type Step = Edit & { from: Selection | undefined; to: Selection | undefined };
  const edits: Step[] = [];
  let cursor = 0;
  let current: string | undefined;
  function record(edit: Step) {
    if (edit.before.length + edit.after.length > maxHistoryUnits) {
      edits.length = cursor = 0;
      return;
    }
    edits.length = cursor;
    // A small string slice can keep its entire backing document alive in V8.
    edits.push(structuredClone(edit));
    let size = edits.reduce((total, item) => total + item.before.length + item.after.length, 0);
    while (edits.length > maxEdits || size > maxHistoryUnits) {
      const first = edits.shift()!;
      size -= first.before.length + first.after.length;
    }
    cursor = edits.length;
  }
  return (source: string, value: string, selection?: Selection, inputType?: string, resultSelection?: Selection) => {
    if (source !== current) edits.length = cursor = 0;
    const undo = inputType === 'historyUndo';
    if (undo || inputType === 'historyRedo') {
      // One browser action may undo multiple keystrokes. Only restore the raw
      // endings if the resulting text agrees exactly with the native edit.
      let candidate = source;
      let index = cursor;
      let match: { index: number; text: string } | undefined;
      while (undo ? index > 0 : index < edits.length) {
        const edit = edits[undo ? index - 1 : index]!;
        index += undo ? -1 : 1;
        const removed = undo ? edit.after : edit.before;
        const inserted = undo ? edit.before : edit.after;
        candidate = candidate.slice(0, edit.start) + inserted + candidate.slice(edit.start + removed.length);
        if ((undo ? edit.beforeLength : edit.afterLength) !== value.length) continue;
        // A typing group may revisit the same LF text with different raw endings.
        // Prefer the boundary whose selection the browser actually restored.
        const expected = undo ? edit.from : edit.to;
        const sameSelection = !resultSelection || (expected?.start === resultSelection.start && expected.end === resultSelection.end);
        if (match && !sameSelection) continue;
        if (projectText(candidate) !== value) continue;
        match = { index, text: candidate };
        if (sameSelection) break;
      }
      if (match) {
        cursor = match.index;
        current = match.text;
        return current;
      }
      // The browser can retain older operations than our window. The current
      // selection may have moved anywhere since that edit.
      edits.length = cursor = 0;
      current = editText(source, value);
    } else {
      current = edits.length || source.includes('\r')
        ? apply(source, value, selection, edit => record({ ...edit, from: selection, to: resultSelection }))
        : projectText(value);
    }
    return current;
  };
}
