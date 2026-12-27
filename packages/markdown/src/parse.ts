import type { Definition, Heading, Link, Nodes, Paragraph, Root } from 'mdast';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';

export type MarkdownAnchor = {
  kind: 'section' | 'paragraph';
  start: number;
  end: number;
  depth: number;
  label: string;
};

export type MarkdownLink = {
  start: number;
  end: number;
  documentId: string;
  version?: number;
  anchorId?: string;
};

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

function* walk(root: Nodes) {
  const stack: Nodes[] = [root];
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    if ('children' in node) {
      for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
    }
  }
}

export function parseMarkdown(source: string): Root {
  const tree = parser.parse(source);
  // Micromark drops an initial BOM. All consumers slice the unmodified JS string.
  if (source.startsWith('\uFEFF') && tree.position?.end.offset === source.length - 1) {
    for (const node of walk(tree)) {
      if (!node.position) continue;
      const { start, end } = node.position;
      for (const point of node === tree ? [end] : [start, end]) {
        if (point.offset !== undefined) point.offset++;
        if (point.line === 1) point.column++;
      }
    }
  }
  return tree;
}

// References can precede definitions. The first definition wins even when external.
function firstDefinitions<T>(tree: Root, resolve: (node: Definition) => T) {
  const definitions = new Map<string, T>();
  for (const node of walk(tree)) {
    if (node.type === 'definition' && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, resolve(node));
    }
  }
  return definitions;
}

// Editing also protects images and destinations outside the document index.
function linkSpans(source: string) {
  const tree = parseMarkdown(source);
  const definitions = firstDefinitions(tree, node => ({
    url: node.url, title: node.title, literal: literalDestination(node, source),
  }));
  const spans = [];
  for (const node of walk(tree)) {
    const { type, position } = node;
    if (type !== 'link' && type !== 'linkReference' && type !== 'definition'
        && type !== 'image' && type !== 'imageReference') continue;
    const start = position?.start.offset;
    const end = position?.end.offset;
    if (start === undefined || end === undefined) continue;
    const destination = 'url' in node
      ? { url: node.url, title: node.title, literal: undefined }
      : definitions.get(node.identifier);
    spans.push({ type, start, end, url: destination?.url, title: destination?.title, literal: destination?.literal });
  }
  return spans;
}

export function insertMarkdownLink(source: string, { start, end, gap = '' }: {
  start: number; end: number; gap?: string;
}, text: string) {
  const left = source.slice(0, start) + gap;
  const next = left + text + source.slice(end);
  const remaining = linkSpans(next);
  const added = remaining.findIndex(item => item.type === 'link'
    && item.start === left.length && item.end === left.length + text.length);
  if (added < 0) return;
  remaining.splice(added, 1);

  // Only wholly selected spans may disappear. A definition inside the selection
  // can change what an untouched reference resolves to anywhere in the document.
  let index = 0;
  for (const before of linkSpans(source)) {
    if (before.start >= start && before.end <= end) continue;
    if (before.start < end && before.end > start) return;
    const shift = before.start >= end ? next.length - source.length : 0;
    const after = remaining[index++];
    if (!after || after.start !== before.start + shift || after.end !== before.end + shift
        || after.type !== before.type || after.url !== before.url
        || after.title !== before.title || after.literal !== before.literal) return;
  }
  return index === remaining.length ? next : undefined;
}

function label(node: Heading | Paragraph) {
  const parts: string[] = [];
  let hasProse = false;
  for (const child of walk(node)) {
    if (child.type === 'text' && /\S/u.test(child.value)) hasProse = true;
    if (child.type === 'text' || child.type === 'inlineCode') parts.push(child.value);
    if (child.type === 'break') parts.push(' ');
  }
  // A single inline code sample or image also has a paragraph wrapper in mdast.
  if (node.type === 'paragraph' && !hasProse) return '';
  const text = parts.join('').trim().replace(/\s+/gu, ' ');
  return Array.from(text.slice(0, 240)).slice(0, 120).join('');
}

type Target = Omit<MarkdownLink, 'start' | 'end'> | { sourcePath: string };
const route = /^#doc\/([a-zA-Z0-9_-]{1,128})(?:\/revisions\/([1-9]\d{0,15}))?(?:\/anchors\/([a-zA-Z0-9_-]{1,128}))?$/;
const sourceRoute = /^#source\/[a-zA-Z0-9_-]{1,128}(?:\/snapshots\/([1-9]\d{0,15}))?$/;

// Keep the persisted index origin-independent. At read/export time only the
// configured instance's literal root URL can stand in for a relative route.
export function internalPath(url: string, origin?: string) {
  if (url.startsWith('#')) return url;
  if (origin && url.startsWith(origin + '/#')) return url.slice(origin.length + 1);
  return undefined;
}

export function literalAutolink(raw: string, url: string) {
  return raw === url || raw === '<' + url + '>';
}

function literalDestination(node: Link | Definition, source: string, origin?: string) {
  // The parser decodes entities and backslash escapes. Only index a literal
  // Prism destination, never text from the caption, title or an encoded route.
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return false;
  const destination = node.type === 'definition'
    ? source.slice(start, end).replace(/^\[(?:\\[\s\S]|[^\\\]])*\]:/, '')
    : source.slice(node.children.at(-1)?.position?.end.offset ?? start + 1, end).replace(/^\]\(/, '');
  return destination.replace(/^[\t\r\n >]*<?/, '').startsWith(node.url)
    || Boolean(origin && node.type === 'link' && node.url.startsWith(origin + '/#')
      && literalAutolink(source.slice(start, end), node.url));
}

function target(node: Link | Definition, source: string, origin?: string): Target | undefined {
  const path = internalPath(node.url, origin);
  if (!path || !literalDestination(node, source, origin)) return;
  const snapshot = sourceRoute.exec(path);
  if (snapshot && (!snapshot[1] || Number.isSafeInteger(Number(snapshot[1])))) return { sourcePath: path };
  const match = route.exec(path);
  if (!match?.[1]) return;
  const version = match[2] ? Number(match[2]) : undefined;
  if (version !== undefined && !Number.isSafeInteger(version)) return;
  return {
    documentId: match[1],
    ...(version !== undefined && { version }),
    ...(match[3] && { anchorId: match[3] }),
  };
}

export function analyzeMarkdown(source: string, origin?: string) {
  const tree = parseMarkdown(source);
  const definitions = firstDefinitions(tree, node => target(node, source, origin));

  const anchors: MarkdownAnchor[] = [];
  const links: MarkdownLink[] = [];
  const sourceLinks: { start: number; end: number; sourcePath: string }[] = [];
  const sections: MarkdownAnchor[] = [];
  for (const block of tree.children) {
    if (block.type === 'heading' && block.position?.start.offset !== undefined) {
      const start = block.position.start.offset;
      // Only document-level headings delimit sections. Each opens and closes once.
      while (sections.length && sections.at(-1)!.depth >= block.depth) sections.pop()!.end = start;
      const section: MarkdownAnchor = {
        kind: 'section', start, end: source.length, depth: block.depth, label: label(block),
      };
      anchors.push(section);
      sections.push(section);
    }
    for (const node of walk(block)) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) continue;
      if (node.type === 'paragraph' && block.type !== 'footnoteDefinition') {
        const text = label(node);
        if (text) anchors.push({ kind: 'paragraph', start, end, depth: 0, label: text });
      } else if (node.type === 'link' || node.type === 'linkReference') {
        const resolved = node.type === 'link' ? target(node, source, origin) : definitions.get(node.identifier);
        if (resolved && 'sourcePath' in resolved) sourceLinks.push({ start, end, ...resolved });
        else if (resolved) links.push({ start, end, ...resolved });
      }
    }
  }
  return { anchors, links, sourceLinks };
}
