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

type Target = Omit<MarkdownLink, 'start' | 'end'>;
const route = /^#doc\/([a-zA-Z0-9_-]{1,128})(?:\/revisions\/([1-9]\d{0,15}))?(?:\/anchors\/([a-zA-Z0-9_-]{1,128}))?$/;

function target(node: Link | Definition, source: string): Target | undefined {
  const match = route.exec(node.url);
  if (!match || !match[1]) return;
  const version = match[2] ? Number(match[2]) : undefined;
  if (version !== undefined && !Number.isSafeInteger(version)) return;

  // The parser decodes entities and backslash escapes. Only index a literal
  // Prism destination, never text from the caption, title or an encoded route.
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return;
  const destination = node.type === 'definition'
    ? source.slice(start, end).replace(/^\[(?:\\[\s\S]|[^\\\]])*\]:/, '')
    : source.slice(node.children.at(-1)?.position?.end.offset ?? start + 1, end).replace(/^\]\(/, '');
  if (!destination.replace(/^[\t\r\n >]*<?/, '').startsWith(node.url)) return;
  return {
    documentId: match[1],
    ...(version !== undefined && { version }),
    ...(match[3] && { anchorId: match[3] }),
  };
}

export function analyzeMarkdown(source: string): { anchors: MarkdownAnchor[]; links: MarkdownLink[] } {
  const tree = parseMarkdown(source);
  const definitions = new Map<string, Target | undefined>();
  // References can precede definitions. The first definition wins even when external.
  for (const node of walk(tree)) {
    if (node.type === 'definition' && !definitions.has(node.identifier)) {
      definitions.set(node.identifier, target(node, source));
    }
  }

  const anchors: MarkdownAnchor[] = [];
  const links: MarkdownLink[] = [];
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
        const resolved = node.type === 'link' ? target(node, source) : definitions.get(node.identifier);
        if (resolved) links.push({ start, end, ...resolved });
      }
    }
  }
  return { anchors, links };
}
