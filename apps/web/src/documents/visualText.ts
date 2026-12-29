import { parseMarkdown } from '@prism/markdown';

type Tree = ReturnType<typeof parseMarkdown>;
export type MarkdownNode = Tree['children'][number];
export type LinkSelection = {
  start: number; end: number; gap?: string;
  replacement?: { source: string; open: string; close: string };
};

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
export function textRange(tree: Tree, start: number, end: number) {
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

export function replacementLink(source: string, range: TextRange): LinkSelection {
  const { from, to, start, end } = range;
  // Replacing the original text also preserves table edges and Setext underlines.
  // Adjacent prose can make **[label](...)** literal. Put the marks inside the label.
  return { start: from, end: to, replacement: { source, open: source.slice(from, start), close: source.slice(end, to) } };
}

// A bare "[x] " is ordinary text in GFM. An encoded space keeps an empty
// task a real checkbox in both Prism and other GFM renderers.
export const emptyTask = '&#32;';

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
  return replace(a, b);
}
