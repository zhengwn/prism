import type { Property } from './templates.js';
import type { DocumentRef } from './tree.js';
import type { Citation } from './sources.js';

export type SearchCitation = Citation & {
  title: string;
  currentVersion: number;
  quoteOmitted?: true;
};

type Excerpt = { text: string; truncated: boolean };
export type SearchContext = Excerpt & ({
  author: { type: 'owner' } | { type: 'agent'; name: string };
  confirmed: boolean;
  citations: SearchCitation[];
  citationsTruncated: boolean;
} | {
  author?: string;
  published?: string;
  originUrl?: string;
});

export type SearchTarget = { kind: 'document' | 'source'; id: string };
export type SearchRequest = {
  query?: string;
  kind?: SearchTarget['kind'];
  rootId?: string;
  tag?: string;
  property?: { name: string; state?: Property['state']; value?: string };
  related?: SearchTarget;
  mode?: 'text' | 'hybrid';
  strict?: boolean;
  limit?: number;
  cursor?: string;
};

export type SearchHit = SearchTarget & {
  title: string;
  version: number;
  field: 'title' | 'body' | 'tag' | 'property' | 'origin' | 'relation' | 'semantic';
  snippet: string;
  path?: DocumentRef[];
  anchorId?: string;
  matchedTerms?: string[];
  historical?: true;
  context?: SearchContext;
};
export type SearchResults = {
  items: SearchHit[];
  total: number;
  next: string | null;
  expanded?: true;
  semantic: 'off' | 'disabled' | 'ready' | 'partial' | 'unavailable';
};

const graphemes = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter('und', { granularity: 'grapheme' }) : undefined;

// Return only actual text from the excerpt. A compatibility character may
// normalize to several code points, and a combining sequence to just one.
export function searchHighlights(text: string, normalizedTerms: string[]): string[] {
  const normalized = text.normalize('NFKC');
  const folded = normalized.toLowerCase();
  const original = new Map<number, number>();
  if (graphemes && (folded.length !== text.length || normalized !== text)) {
    let position = 0;
    for (const { segment, index } of graphemes.segment(text)) {
      original.set(position, index);
      position += segment.normalize('NFKC').toLowerCase().length;
    }
    original.set(position, text.length);
  }
  const actual = new Set<string>();
  for (const term of normalizedTerms) {
    if (!term) continue;
    for (let i = folded.indexOf(term); i >= 0; i = folded.indexOf(term, i + 1)) {
      const start = original.size ? original.get(i) : i;
      const end = original.size ? original.get(i + term.length) : i + term.length;
      if (start === undefined || end === undefined) continue;
      const raw = text.slice(start, end);
      if (raw.normalize('NFKC').toLowerCase() === term) actual.add(raw);
    }
  }
  return [...actual];
}
