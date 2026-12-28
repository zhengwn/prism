import {
  filterDocumentTargets, type SearchCitation, type SearchContext, type SearchHit, type SearchResults, type SourceSnapshot,
} from '@prism/contracts';
import { accessScope, type Actor } from './access.js';
import { PageError } from './page-input.js';
import type { PageStore } from './page-store.js';
import type { ReferenceStore } from './references.js';
import { excerptWindow, locate } from './search-excerpt.js';
import type { SearchInput } from './search-input.js';
import type { Passage } from './semantic.js';
import type { SourceStore } from './sources.js';
import type { VisibilityStore } from './visibility.js';

export const searchContextLimits = { chars: 8000, items: 5, defaultItems: 3, citations: 2 } as const;

type ContextStore = VisibilityStore & Pick<PageStore, 'library' | 'read'> & {
  sources: Pick<SourceStore, 'head' | 'get' | 'citations'>;
  references: Pick<ReferenceStore, 'anchors'>;
};

const clean = (value: string) => filterDocumentTargets(value);
const length = (value: string) => Array.from(value).length;

// One reader, one page, one read snapshot. A source hit and a document
// pin may use the same immutable revision in either ranking order.
function evidence(store: ContextStore, library: string) {
  const heads = new Map<string, { title: string; version: number }>();
  const versions = new Map<string, SourceSnapshot>();
  function head(id: string) {
    if (!heads.has(id)) heads.set(id, store.sources.head(library, id));
    return heads.get(id)!;
  }
  function read(id: string, version: number, current = false) {
    const key = id + ':' + version;
    let source = versions.get(key);
    if (!source) {
      source = store.sources.get(library, id, current ? undefined : version);
      if (!source || source.version !== version || source.id !== id) throw new PageError('cursor_changed');
      versions.set(key, source);
      if (current) heads.set(id, source);
    }
    if (current && head(id).version !== version) throw new PageError('cursor_changed');
    return source;
  }
  return { head, read };
}

type Pin = { data: SearchCitation; quote?: string };
type Entry = {
  context: SearchContext; pins: Pin[]; body: string;
  focus: ReturnType<typeof locate>; budget: number;
};

// Called only on the selected page within the same snapshot as the
// ranking or its final revalidation. Context never enters the rank cache.
export function searchContext(store: ContextStore, actor: Actor, expectedLibrary: string, expectedAgent: string,
    result: SearchResults, input: SearchInput, chars: number, passage: (hit: SearchHit) => Passage | undefined): SearchResults {
  const { library, visibility, grant } = accessScope(store, actor);
  if (!grant || grant.id !== expectedAgent || library !== expectedLibrary) throw new PageError('cursor_changed');
  const sources = evidence(store, library);

  // Load visible metadata once, before sharing the budget. Neither hidden
  // pins nor other readers' permissions can consume space in this page.
  const entries = result.items.map((hit, i): Entry => {
    const budget = Math.floor(chars / result.items.length) + Number(i < chars % result.items.length);
    const { id, version } = hit;
    if (hit.kind === 'source') {
      if (!visibility.canReadSource(id)) throw new PageError('missing');
      const source = sources.read(id, version, true);
      const body = clean(source.text);
      const focus = locate(body, hit, input, 0, passage(hit), chars);
      const context = {
        ...excerptWindow(body, focus, budget),
        ...(source.author && { author: clean(source.author) }),
        ...(source.published && { published: clean(source.published) }),
        ...(source.url && { originUrl: clean(source.url) }),
      };
      return { body, focus, budget, context, pins: [] };
    }

    visibility.access(id);
    const page = store.read(library, id);
    if (!page || page.id !== id || page.version !== version) throw new PageError('cursor_changed');
    const body = clean(page.markdown);
    let anchor = 0;
    if (hit.anchorId && hit.field === 'body') {
      const match = store.references.anchors(library, id, version).find(a => a.id === hit.anchorId);
      if (!match) throw new PageError('cursor_changed');
      anchor = clean(page.markdown.slice(0, match.start)).length;
    }
    const focus = locate(body, hit, input, anchor, passage(hit), chars);
    const pins: Pin[] = [];
    let citationsTruncated = false;
    for (const { sourceId, snapshot, locator, quote } of store.sources.citations(library, id, version)) {
      if (!visibility.canReadSource(sourceId)) continue;
      if (pins.length === searchContextLimits.citations) {
        citationsTruncated = true;
        break;
      }
      const head = sources.head(sourceId);
      const origin = head.version === snapshot ? head : sources.read(sourceId, snapshot);
      const data = { sourceId, snapshot, locator: clean(locator), title: clean(origin.title), currentVersion: head.version };
      pins.push({ data, ...(quote && { quote }) });
    }

    const context: SearchContext = {
      ...excerptWindow(body, focus, budget),
      author: page.agentName ? { type: 'agent', name: clean(page.agentName) } : { type: 'owner' },
      confirmed: page.confirmedAt !== undefined, citations: pins.map(pin => pin.data), citationsTruncated,
    };
    return { body, focus, budget, context, pins };
  });

  // Reserve each hit's excerpt first. Assign whole quotes in rank order,
  // using spare space or part of that hit's own share. Never displace a
  // complete matching span or take another hit's reserved text.
  let remaining = chars - entries.reduce((sum, row) => sum + length(row.context.text), 0);
  for (const { context, pins, budget, body, focus } of entries) {
    const minimum = Math.max(focus.width, Math.ceil(budget / 2));
    for (const { data, quote } of pins) {
      if (!quote) continue;
      data.quoteOmitted = true;
      const size = length(quote);
      const used = length(context.text);
      if (size > remaining + Math.max(0, used - minimum) || clean(quote) !== quote) continue;
      const source = sources.read(data.sourceId, data.snapshot);
      if (!source.text.includes(quote) || !clean(source.text).includes(quote)) continue;
      data.quote = quote;
      delete data.quoteOmitted;
      if (size > remaining) {
        Object.assign(context, excerptWindow(body, focus, used + remaining - size));
        remaining += used - length(context.text);
      }
      remaining -= size;
    }
  }

  // Longer windows can now use any surplus left by later short items.
  for (const { context, body, focus } of entries) {
    if (!remaining) break;
    if (!context.truncated) continue;
    const used = length(context.text);
    const next = excerptWindow(body, focus, used + remaining);
    const extra = length(next.text) - used;
    if (extra <= 0) continue;
    Object.assign(context, next);
    remaining -= extra;
  }
  return { ...result, items: result.items.map((hit, i) => ({ ...hit, context: entries[i]!.context })) };
}
