export type DiffLine = {
  before: number | null;
  after: number | null;
  raw: string;
};

export type SourceBlock = { firstLine: number; source: string; continues: boolean };

// Keep the terminator on the line it belongs to. A final newline does not
// introduce a synthetic empty line, and a change in line endings is an edit.
export function rawLines(source: string): string[] {
  return source.match(/[^\r\n]*(?:\r\n?|\n)|[^\r\n]+/g) ?? [];
}

function blocks(source: string) {
  const pages: SourceBlock[] = [];
  let start = 0;
  let line = 1;
  let firstLine = 1;
  for (let i = 0; i < source.length;) {
    const code = source.codePointAt(i)!;
    const newline = code === 10 || code === 13;
    // Never split CRLF or a surrogate pair at the character budget.
    i += code > 0xffff || (code === 13 && source[i + 1] === '\n') ? 2 : 1;
    if (newline) line++;
    if (i === source.length || line - firstLine === 96 || i - start >= 16384) {
      pages.push({ firstLine, source: source.slice(start, i), continues: !newline && i < source.length });
      firstLine = line;
      start = i;
    }
  }
  return pages;
}

export function diffMarkdown(before: string, after: string) {
  if (before === after) return { kind: 'equal' } as const;
  const left = blocks(before);
  const right = blocks(after);
  // At most 384 lines per side, 385² Uint16 cells and 768 rendered rows.
  // Larger inputs use one bounded page per side, without constructing a line array.
  if (left.length > 4 || right.length > 4) return { kind: 'source', left, right } as const;

  const a = rawLines(before);
  const b = rawLines(after);
  const width = b.length + 1;
  const lcs = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      const cell = i * width + j;
      lcs[cell] = a[i] === b[j] ? 1 + lcs[cell + width + 1]!
        : Math.max(lcs[cell + width]!, lcs[cell + 1]!);
    }
  }

  const rows: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    const cell = i * width + j;
    if (a[i] === b[j]) {
      rows.push({ before: i + 1, after: j + 1, raw: a[i]! });
      i++;
      j++;
    } else if (j === b.length || (i < a.length && lcs[cell + width]! >= lcs[cell + 1]!)) {
      rows.push({ before: i + 1, after: null, raw: a[i]! });
      i++;
    } else {
      rows.push({ before: null, after: j + 1, raw: b[j]! });
      j++;
    }
  }
  return { kind: 'lines', rows, added: rows.length - a.length, removed: rows.length - b.length } as const;
}
