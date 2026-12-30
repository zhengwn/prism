import { parseMarkdown } from '@prism/markdown';

type Tree = ReturnType<typeof parseMarkdown>;
export type MarkdownNode = Tree['children'][number];
export type LinkSelection = {
  start: number; end: number; gap?: string;
  replacement?: { source: string; open: string; close: string };
};

// Each container owns its child keys. When a paragraph disappears on blur,
// the browser must still be able to focus the same sibling it just hit.
export type BlockKey = { id: number; children?: BlockKey[] };

export function blockKey(keys: BlockKey[], index: number): BlockKey {
  return keys[index] ?? { id: (keys.at(-1)?.id ?? -1) + 1 + index - keys.length };
}

export function withoutParagraph(keys: BlockKey[], nodes: MarkdownNode[], path: MarkdownNode[]): BlockKey[] {
  const [node, ...rest] = path;
  if (!node) return keys;
  const index = nodes.indexOf(node);
  if (index === -1) return keys;
  const result = nodes.map((_, i) => blockKey(keys, i));
  if (node.type === 'paragraph') result.splice(index, 1);
  else if ('children' in node) {
    const key = result[index]!;
    result[index] = { id: key.id, children: withoutParagraph(key.children ?? [], node.children, rest) };
  }
  return result;
}

export function selectionPath(source: string | Tree, left: number, right: number) {
  let nodes: MarkdownNode[];
  try { nodes = (typeof source === 'string' ? parseMarkdown(source) : source).children; }
  catch { return []; }
  const path: MarkdownNode[] = [];
  while (nodes.length) {
    const parent = nodes.find(node => (node.position?.start.offset ?? Infinity) <= left
      && (node.position?.end.offset ?? -1) >= right);
    if (!parent) break;
    path.push(parent);
    if (!('children' in parent)) break;
    nodes = parent.children;
  }
  return path;
}

function mark(node: MarkdownNode | undefined) {
  return node?.type === 'strong' || node?.type === 'emphasis' || node?.type === 'delete';
}

// Only a chain of marks with a single child belongs wholly to the erased text.
export function textRange(tree: Tree | string, start: number, end: number) {
  const path = selectionPath(tree, start, end);
  const leaf = path.at(-1);
  if (start === end || leaf?.type !== 'text' || leaf.position?.start.offset !== start
      || leaf.position.end.offset !== end) return;
  let index = path.length - 1;
  while (index > 0) {
    const outer = path[index - 1]!;
    if (!mark(outer) || !('children' in outer) || outer.children.length !== 1) break;
    index--;
  }
  const node = path[index];
  const from = node?.position?.start.offset ?? start;
  const to = node?.position?.end.offset ?? end;
  return { path, index, node, from, to, start, end };
}

type TextRange = NonNullable<ReturnType<typeof textRange>>;

// The final backslashes and optional ! can escape [ or turn a link into an image.
export function prefixEscapeStart(source: string, end = source.length) {
  let start = source[end - 1] === '!' ? end - 1 : end;
  while (source[start - 1] === '\\') start--;
  return start;
}

function needsBangEscape(source: string, end: number) {
  return source[end - 1] === '!' && (end - prefixEscapeStart(source, end)) % 2 === 1;
}

export function linkPosition(source: string, selection: LinkSelection) {
  const { start, end, gap } = selection;
  if (gap || !needsBangEscape(source, start)) return selection;
  // Extending a partial selection over an existing image would make it
  // look wholly selected to the Markdown link validator.
  if (source[start] === '[' && end > start && selectionPath(source, start - 1, start)
      .some(node => node.type === 'image' || node.type === 'imageReference')) return selection;
  return { start: start - 1, end, gap: '\\!' };
}

export function replacementLink(source: string, range: TextRange): LinkSelection {
  const { from, to, start, end } = range;
  // Replacing the original text also preserves table edges and Setext underlines.
  // Adjacent prose can make **[label](...)** literal. Put the marks inside the label.
  const replacement = { source, open: source.slice(from, start), close: source.slice(end, to) };
  // Keep outer marks when a following boundary still lets them close.
  if (replacement.open && needsBangEscape(source, from)
      && (to === source.length || /[\s\p{P}\p{S}]/u.test(source[to]!))) {
    return { start, end, replacement: { source, open: '', close: '' } };
  }
  return { start: from, end: to, replacement };
}

// A bare "[x] " is ordinary text in GFM. An encoded space keeps an empty
// task a real checkbox in both Prism and other GFM renderers.
export const emptyTask = '&#32;';

// Erasing a separator may join equal marks, but must never turn surviving
// prose into a link or combine two code spans. Ignore only text-node splits.
function inlineContent(source: string, nodes: MarkdownNode[], skip?: MarkdownNode) {
  const parts: { kind: string; text: string }[] = [];
  function add(node: MarkdownNode, marks: string) {
    if (node === skip) return;
    if (mark(node) && 'children' in node) {
      for (const child of node.children) add(child, marks + node.type + '/');
      return;
    }
    const kind = marks + node.type;
    const last = parts.at(-1);
    if (node.type === 'text' && last?.kind === kind) last.text += node.value;
    else parts.push({ kind, text: node.type === 'text' ? node.value
      : source.slice(node.position?.start.offset, node.position?.end.offset) });
  }
  for (const node of nodes) add(node, '');
  return JSON.stringify(parts);
}

export function clearText(source: string, range: TextRange) {
  const { path, index, node, from, to, start, end } = range;
  const parent = path[index - 1];
  const outer = path[index - 2];
  const replace = (left: number, right: number, text = '') => source.slice(0, left) + text + source.slice(right);
  if (!node || !parent || !('children' in parent)) return replace(start, end);
  const begin = parent.position?.start.offset;
  const finish = parent.position?.end.offset;
  if (parent.children.length === 1 && begin !== undefined && finish !== undefined) {
    if (parent.type === 'heading' && /[\r\n]/.test(source.slice(to, finish))) {
      // Setext underlines left on their own become rules or literal text.
      return replace(begin, finish, '#'.repeat(parent.depth) + ' ');
    }
    if (parent.type === 'paragraph' && outer?.type === 'listItem' && typeof outer.checked === 'boolean'
        && outer.children[0] === parent) return replace(from, to, emptyTask);
    if (parent.type === 'tableCell' && outer?.type === 'tableRow') {
      const leading = outer.children[0] === parent && source[begin] !== '|';
      const trailing = outer.children.at(-1) === parent && !source.slice(to, finish).includes('|');
      return replace(from, to, (leading ? '|' : '') + (trailing ? '|' : ''));
    }
  }
  // Join equal marks across the removed span. Leaving the adjacent closing
  // and opening delimiters in place would display them as literal stars, etc.
  const i = parent.children.findIndex(child => child === node);
  let left = parent.children[i - 1];
  let right = parent.children[i + 1];
  let a = from;
  let b = to;
  while (left && right && mark(left) && left.type === right.type && 'children' in left && 'children' in right) {
    const last = left.children.at(-1);
    const first = right.children[0];
    const l = last?.position?.end.offset;
    const r = first?.position?.start.offset;
    if (l === undefined || r === undefined || left.position?.end.offset !== a || right.position?.start.offset !== b
        || source.slice(l, a) !== source.slice(b, r)) break;
    a = l;
    b = r;
    left = last;
    right = first;
  }
  const plain = replace(from, to);
  if (i <= 0 || i === parent.children.length - 1 || begin === undefined || finish === undefined) return plain;
  const expected = inlineContent(source, parent.children, node);
  const preserves = (candidate: string) => {
    const end = finish + candidate.length - source.length;
    // A single mark can occupy the exact range of its containing paragraph.
    const next = selectionPath(candidate, begin, end)[index - 1];
    return next && next.type === parent.type && 'children' in next
      && inlineContent(candidate, next.children) === expected;
  };
  // Nested marks can already separate the two runs without any rewriting.
  if (preserves(plain)) return plain;
  if (a !== from) {
    const merged = replace(a, b);
    if (preserves(merged)) return merged;
  }
  // Keep independent spans by alternating equivalent * and _ delimiters.
  for (const sibling of [parent.children[i + 1], parent.children[i - 1]]) {
    if (sibling?.type !== 'strong' && sibling?.type !== 'emphasis') continue;
    const start = sibling.position?.start.offset;
    const end = sibling.position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const other = (source[start] === '*' ? '_' : '*').repeat(sibling.type === 'strong' ? 2 : 1);
    const changed = source.slice(0, start) + other + source.slice(start + other.length, end - other.length)
      + other + source.slice(end);
    const candidate = changed.slice(0, from) + changed.slice(to);
    if (preserves(candidate)) return candidate;
  }
  if (/[([!]/.test(source[b] ?? '')) {
    const escaped = replace(a, b, '\\');
    if (preserves(escaped)) return escaped;
  }
  // Some adjacent spans (for example, two bare code runs) have no lossless
  // delimiter here. Let the user choose the boundary in the original source.
  return undefined;
}
