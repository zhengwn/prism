import { analyzeMarkdown, type MarkdownAnchor, type MarkdownLink } from './parse.js';

export type IndexedAnchor = MarkdownAnchor & { id: string };
type Previous = { source: string; anchors: IndexedAnchor[] };

// A section includes its descendants. Use just the full ATX or Setext heading
// as its identity, never the shortened display label or the changing body.
function heading(raw: string) {
  if (/^#{1,6}(?:[ \t\r\n]|$)/.test(raw)) return raw.split(/[\r\n]/, 1)[0]!;
  const underline = /(?:\r\n?|\n)[ \t]*(?:=+|-+)[ \t]*(?=[\r\n]|$)/.exec(raw);
  return underline ? raw.slice(0, underline.index + underline[0].length) : raw;
}

function scan(source: string, anchors: MarkdownAnchor[]) {
  const unique = new Map<string, number>();
  const spans = anchors.map((anchor, i) => {
    const raw = source.slice(anchor.start, anchor.end);
    const text = anchor.kind === 'section' ? heading(raw) : raw;
    const key = anchor.depth + ':' + text;
    unique.set(key, unique.has(key) ? -1 : i);
    return { anchor, text, key, end: anchor.start + text.length };
  });
  return { source, spans, unique };
}

type Scan = ReturnType<typeof scan>;

function retainsText(a: string, b: string) {
  // Structural punctuation or whitespace alone is not evidence of continuity.
  const content = /[\p{L}\p{N}\p{Extended_Pictographic}]/gu;
  const length = Math.min(a.length, b.length);
  let prefix = 0;
  let suffix = 0;
  while (prefix < length && a[prefix] === b[prefix]) prefix++;
  while (suffix < length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  // A single common word-initial or a list number cannot identify a replacement paragraph.
  // Require an intact insertion/deletion or substantive unchanged boundaries of a local edit.
  const boundary = a.slice(0, prefix) + a.slice(a.length - suffix);
  const kept = boundary.match(content)?.length ?? 0;
  if (prefix + suffix === length) return kept > 0;
  if (kept < 2) return false;
  const shorter = a.length <= b.length ? a : b;
  return kept * 2 >= (shorter.match(content)?.length ?? 0);
}

function localEdit(old: Scan, i: number, next: Scan, j: number) {
  const a = old.spans[i]!;
  const b = next.spans[j]!;
  if (a.anchor.depth !== b.anchor.depth || old.unique.get(a.key) !== i || next.unique.get(b.key) !== j
      || next.unique.has(a.key) || old.unique.has(b.key)) return false;
  // Check all intervening source, including fences, HTML, separators and list markers.
  const before = (s: Scan, n: number) => s.source.slice(s.spans[n - 1]?.end ?? 0, s.spans[n]!.anchor.start);
  const after = (s: Scan, n: number) => s.source.slice(s.spans[n]!.end, s.spans[n + 1]?.anchor.start);
  if (before(old, i) !== before(next, j) || after(old, i) !== after(next, j)) return false;
  if (retainsText(a.text, b.text)) return true;
  if (a.anchor.kind !== 'section') return false;
  // A complete heading rename may still have the identical nonempty section body.
  const body = old.source.slice(a.end, a.anchor.end);
  return Boolean(body.trim()) && body === next.source.slice(b.end, b.anchor.end);
}

export function indexMarkdown(source: string, version: number, previous?: Previous): {
  anchors: IndexedAnchor[]; links: MarkdownLink[];
} {
  const { anchors, links } = analyzeMarkdown(source);
  const indexed = anchors.map(anchor => ({ ...anchor, id: `a_${version}_${anchor.kind}_${anchor.start}` }));
  if (!previous?.anchors.length || !indexed.length) return { anchors: indexed, links };

  const prior = [...previous.anchors].sort((a, b) => a.start - b.start);
  if (source === previous.source) {
    // A metadata-only revision leaves even repeated paragraphs unambiguous.
    for (const [i, item] of indexed.entries()) {
      const same = prior[i];
      if (same?.start === item.start && same.kind === item.kind) item.id = same.id;
    }
    return { anchors: indexed, links };
  }

  const old = scan(previous.source, prior);
  const next = scan(source, indexed);
  const exact = next.spans.map(({ key }, i) => {
    const index = old.unique.get(key);
    return index !== undefined && index >= 0 && next.unique.get(key) === i ? index : undefined;
  });
  for (const [i, item] of indexed.entries()) {
    const match = exact[i];
    if (match !== undefined) {
      item.id = prior[match]!.id;
      continue;
    }
    // Only one unmatched node may lie between the same two exact boundaries.
    // A local match never serves as evidence for its neighbours.
    const left = i === 0 ? -1 : exact[i - 1];
    const right = i + 1 === indexed.length ? prior.length : exact[i + 1];
    if (left !== undefined && right === left + 2 && localEdit(old, left + 1, next, i)) {
      item.id = prior[left + 1]!.id;
    }
  }
  return { anchors: indexed, links };
}
