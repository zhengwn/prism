import { markdownBytes, type LibraryPage, type ParagraphChange } from '@prism/contracts';
import { analyzeMarkdown } from '@prism/markdown';
import type { DocumentStore } from './documents.js';
import { identifier, PageError } from './page-input.js';
import type { Visibility } from './tree.js';

export function validMarkdown(input: unknown) {
  if (typeof input !== 'string' || input.includes('\0') || /\p{Cs}/u.test(input)
      || Buffer.byteLength(input) > markdownBytes) throw new PageError('invalid');
  return input;
}

export function paragraphInput(input: unknown): ParagraphChange {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(k => k !== 'anchorId' && k !== 'markdown')
      || !('anchorId' in input) || !('markdown' in input)) throw new PageError('invalid');
  const markdown = validMarkdown(input.markdown);
  const { anchors } = analyzeMarkdown(markdown);
  const [anchor] = anchors;
  if (anchors.length !== 1 || anchor?.kind !== 'paragraph' || anchor.start !== 0 || anchor.end !== markdown.length) {
    throw new PageError('invalid');
  }
  return { anchorId: identifier(input.anchorId), markdown };
}

export function editParagraph(store: DocumentStore, library: string, page: LibraryPage, change: ParagraphChange, visible?: Visibility) {
  const anchors = store.references.anchors(library, page.id, page.version);
  const anchor = anchors.find(item => item.id === change.anchorId && item.kind === 'paragraph');
  if (!anchor) throw new PageError('anchor_missing');
  const before = page.markdown.slice(anchor.start, anchor.end);
  if (visible && visible.text(before) !== before) throw new PageError('missing');
  if (before === change.markdown) throw new PageError('invalid');
  const markdown = validMarkdown(page.markdown.slice(0, anchor.start) + change.markdown + page.markdown.slice(anchor.end));
  // Reparse in context: lists, setext headings or reference definitions can affect neighbouring blocks.
  const { anchors: after } = analyzeMarkdown(markdown);
  const delta = change.markdown.length - before.length;
  if (after.length !== anchors.length || anchors.some((item, i) => {
    const expectedStart = item.start + (item.start >= anchor.end ? delta : 0);
    const expectedEnd = item.end + (item.end >= anchor.end ? delta : 0);
    const next = after[i];
    return next?.kind !== item.kind || next.start !== expectedStart || next.end !== expectedEnd;
  })) throw new PageError('invalid');
  return { markdown, before };
}
