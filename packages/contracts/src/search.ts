import type { Property } from './templates.js';
import type { DocumentRef } from './tree.js';

export type SearchTarget = { kind: 'document' | 'source'; id: string };
export type SearchRequest = {
  query?: string;
  kind?: SearchTarget['kind'];
  rootId?: string;
  tag?: string;
  property?: { name: string; state?: Property['state']; value?: string };
  related?: SearchTarget;
  mode?: 'text' | 'hybrid';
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
};
export type SearchResults = {
  items: SearchHit[];
  total: number;
  next: string | null;
  semantic: 'off' | 'disabled' | 'ready' | 'partial' | 'unavailable';
};
