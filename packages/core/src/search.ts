import { createHash } from 'node:crypto';
import {
  filterDocumentTargets, type DocumentAnchor, type DocumentRef, type LibraryPage, type PageSummary,
  type SearchHit, type SearchResults, type SearchTarget,
} from '@prism/contracts';
import type { AgentSession } from './agents.js';
import type { DocumentStore } from './documents.js';
import { PageError } from './page-input.js';
import { references } from './references.js';
import { normalize, searchInput, type SearchInput } from './search-input.js';
import { similar, type EmbeddingProvider, type Passage, type VectorCache } from './semantic.js';
import { Visibility } from './tree.js';

export interface SearchIndex extends VectorCache {
  candidates(library: string, documents: string[], sources: string[], terms: string[]): SearchTarget[];
  sourceIds(library: string, agent: string | null): string[];
}
type Actor = string | AgentSession;
type Field = { name: Exclude<SearchHit['field'], 'semantic' | 'relation'>; value: string };
type Card = {
  key: string; head: Omit<SearchHit, 'snippet' | 'field'>; fields: Field[];
  body: string; anchors: DocumentAnchor[];
};
const weights = { title: 9, tag: 6, property: 5, origin: 4, body: 3 };
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('base64url');
const clean = (value: string) => filterDocumentTargets(value);
const ref = (item: SearchTarget) => item.kind + ':' + item.id;

function accepts(page: LibraryPage, input: SearchInput) {
  const { tag, property } = input;
  if (tag && !page.tags?.some(value => normalize(clean(value)) === normalize(tag))) return false;
  return !property || page.properties?.some(item => normalize(clean(item.name)) === normalize(property.name)
    && (!property.state || property.state === item.state)
    && (!property.value || (item.state === 'value' && normalize(clean(item.value)) === normalize(property.value))));
}

function pathFor(page: LibraryPage, pages: Map<string, PageSummary>) {
  const path: DocumentRef[] = [];
  let id = page.parentId;
  while (id) {
    const ancestor = pages.get(id);
    if (!ancestor) break;
    if (path.length >= pages.size) throw new Error('Invalid document hierarchy.');
    path.push({ id, title: clean(ancestor.title) });
    id = ancestor.parentId;
  }
  return path.reverse();
}

function documentCard(page: LibraryPage, path: DocumentRef[], anchors: DocumentAnchor[]): Card {
  const { id, version } = page;
  const title = clean(page.title);
  const fields: Field[] = [{ name: 'title', value: title }];
  for (const tag of page.tags ?? []) fields.push({ name: 'tag', value: clean(tag) });
  for (const item of page.properties ?? []) {
    fields.push({ name: 'property', value: clean(item.name) });
    fields.push({ name: 'property', value: item.state === 'value' ? clean(item.value) : item.state });
  }
  fields.push({ name: 'body', value: clean(page.markdown) });
  return { head: { kind: 'document', id, title, version, path }, key: 'document:' + id, fields, anchors, body: page.markdown };
}

// Cap fragments on code point boundaries, including snippets for Chinese and mixed-script matches.
const snippetSize = 250;

function excerpt(value: string) {
  return value.length <= snippetSize ? value : Array.from(value.slice(0, 2 * snippetSize)).slice(0, snippetSize).join('');
}

function contextStart(value: string, folded: string, term: string) {
  let offset = folded.indexOf(term);
  // Compatibility characters may expand or combine. Map the hit back to the original text.
  if (offset && (folded.length !== value.length || !normalize(value.slice(offset, offset + term.length)).includes(term))) {
    let left = 0;
    let right = value.length;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (normalize(value.slice(0, mid)).length <= offset) left = mid + 1;
      else right = mid;
    }
    offset = Math.max(0, left - 1);
  }
  let start = Math.max(0, offset - 50);
  if (/[\uDC00-\uDFFF]/.test(value.charAt(start))) start--;
  return start;
}

// Paragraph positions refer to the unmasked source. Compare them with the intervening
// headings, code and other text, never with the union of terms in separate paragraphs.
function* fragments(card: Card, field: Field, full: boolean): Generator<{ value: string; anchorId?: string }> {
  const paragraphs = field.name === 'body' ? card.anchors.filter(item => item.kind === 'paragraph') : [];
  for (const { start, end, id } of paragraphs) {
    yield { value: clean(card.body.slice(start, end)), anchorId: id };
  }
  // A phrase can span a Markdown prefix and the start of a paragraph.
  if (full || !paragraphs.length) {
    yield { value: field.value };
    return;
  }
  let offset = 0;
  for (const { start, end } of paragraphs) {
    if (start > offset) yield { value: clean(card.body.slice(offset, start)) };
    offset = end;
  }
  if (offset < card.body.length) yield { value: clean(card.body.slice(offset)) };
}

// Each occurrence covers an interval of possible snippet starts. Merge overlapping
// intervals of the same word so even hundreds of repetitions count only once.
function bestWindow(text: string, words: string[], minimum: number) {
  const points = /[\uD800-\uDBFF]/.test(text) ? new Uint32Array(text.length + 1) : undefined;
  let length = text.length;
  if (points) {
    let offset = 0;
    length = 0;
    for (const point of text) {
      offset += point.length;
      points[offset] = ++length;
    }
  }
  const changes = new Int16Array(length + 2);
  for (const word of words) {
    let next = 0;
    for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) {
      const end = i + word.length;
      const left = Math.max(next, (points?.[end] ?? end) - snippetSize);
      const right = (points?.[i] ?? i) + 1;
      if (left >= right) continue;
      changes[left]!++;
      changes[right]!--;
      next = right;
    }
  }
  let coverage = 0;
  let start: number | undefined;
  for (let i = 0; i <= length - snippetSize; i++) {
    coverage += changes[i]!;
    if (coverage < minimum) continue;
    start = i;
    if (coverage === words.length) break;
    minimum = coverage + 1;
  }
  if (start !== undefined) return points?.indexOf(start) ?? start;
}

function bestSnippet(value: string, terms: string[], phrase: string, minimum: number) {
  const text = normalize(value);
  const matches = terms.filter(term => text.includes(term));
  if (!matches.length) return;
  const full = text.includes(phrase);
  const maximum = matches.length + Number(full);
  if (maximum < minimum) return;
  if (value.length <= snippetSize) return { snippet: value, coverage: maximum };

  const count = (part: string) => {
    const folded = normalize(part);
    return matches.filter(term => folded.includes(term)).length + Number(full && folded.includes(phrase));
  };
  const start = contextStart(value, text, full ? phrase : matches[0]!);
  const initial = excerpt(value.slice(start));
  let coverage = count(initial);
  let snippet = (start ? '…' : '') + initial;
  // Use occurrence offsets only when folding preserves positions and case is
  // context-independent (a Greek final sigma depends on the window boundary).
  if (coverage < maximum && text.length === value.length && value.normalize('NFKC') === value && !value.includes('Σ')) {
    const offset = bestWindow(text, full ? [...matches, phrase] : matches, Math.max(minimum, coverage + 1));
    if (offset !== undefined) {
      const part = excerpt(value.slice(offset));
      return { snippet: (offset ? '…' : '') + part, coverage: count(part) };
    }
  } else if (coverage < maximum) {
    // Check only ranges of possible starts that can improve the displayed window.
    // An isolated first hit need not be near the best cluster of terms.
    // Keep UTF-16 boundaries for astral characters. Rejoining a character array
    // for every overlapping window is expensive on long, densely matched lines.
    const offsets = /[\uD800-\uDBFF]/.test(value) ? new Uint32Array(value.length + 1) : undefined;
    let length = value.length;
    if (offsets) {
      length = 0;
      let offset = 0;
      for (const point of value) {
        offset += point.length;
        offsets[++length] = offset;
      }
    }
    const scan = (left: number, right: number) => {
      if (coverage === maximum) return;
      const span = value.slice(offsets?.[left] ?? left, offsets?.[right + snippetSize] ?? right + snippetSize);
      const possible = count(span);
      if (possible < minimum || possible <= coverage) return;
      if (left === right) {
        coverage = possible;
        snippet = (left ? '…' : '') + span;
        return;
      }
      const mid = Math.floor((left + right) / 2);
      scan(left, mid);
      scan(mid + 1, right);
    };
    const last = length - snippetSize;
    for (let i = 0; i <= last && coverage < maximum; i += snippetSize) scan(i, Math.min(last, i + snippetSize - 1));
  }
  if (coverage >= minimum) return { snippet, coverage };
}

function literal(card: Card, input: SearchInput) {
  const { terms, query } = input;
  const phrase = normalize(query);
  const matched = new Set<string>();
  let selection: { field: Field['name']; snippet: string; coverage: number; weight: number; anchorId?: string } | undefined;
  let score = 0;
  for (const field of card.fields) {
    const text = normalize(field.value);
    const matches = terms.filter(term => text.includes(term));
    if (!matches.length) continue;
    for (const term of matches) matched.add(term);
    const full = text.includes(phrase);
    // Ranking uses complete fields. Only the excerpt competes on visible coverage.
    const weight = weights[field.name] + (text === phrase ? 20 : full ? 5 : 0);
    score = Math.max(score, weight + matches.length);
    const maximum = matches.length + Number(full);
    for (const { value, anchorId } of fragments(card, field, full)) {
      // On equal coverage prefer the stronger field, then a readable paragraph.
      // A normalized match can take more than 250 original code points. Keep
      // its location as a fallback until a complete term fits in the snippet.
      const minimum = selection ? selection.coverage + Number(weight <= selection.weight) : 0;
      if (minimum > maximum) break;
      const candidate = bestSnippet(value, matches, phrase, minimum);
      if (!candidate) continue;
      selection = { field: field.name, weight, ...candidate, ...(anchorId && { anchorId }) };
      if (candidate.coverage === maximum) break;
    }
  }
  if (matched.size !== terms.length) return;
  if (selection) {
    const { field, snippet, anchorId } = selection;
    return { hit: { ...card.head, field, snippet, ...(anchorId && { anchorId }) }, score };
  }
  const filter = input.property?.value ?? input.property?.name ?? input.tag;
  const best = filter ? card.fields.find(field => (field.name === 'property' || field.name === 'tag')
    && normalize(field.value) === normalize(filter)) : undefined;
  const hit: SearchHit = { ...card.head, field: best?.name ?? (input.related ? 'relation' : 'body'),
    snippet: excerpt((best?.value ?? clean(card.body)) || card.head.title) };
  return { hit, score };
}

function* passages(cards: Card[]): Generator<Passage> {
  for (const { key, head, body, anchors } of cards) {
    const title = head.title;
    yield { key, text: title, snippet: title };
    const paragraphs = anchors.filter(item => item.kind === 'paragraph');
    let index = 0;
    for (const block of body.matchAll(/[^\r\n]+/gu)) {
      const value = clean(block[0]).trim();
      if (!value) continue;
      // Use raw source ranges before trimming or masking. Prefixes and soft breaks move line starts.
      const endOffset = block.index + block[0].length;
      while (index < paragraphs.length && paragraphs[index]!.end <= block.index) index++;
      const paragraph = paragraphs[index];
      const anchorId = paragraph && paragraph.start < endOffset && (paragraphs[index + 1]?.start ?? Infinity) >= endOffset
        ? paragraph.id : undefined;
      for (let i = 0; i < value.length;) {
        let end = Math.min(value.length, i + 2000);
        if (/[\uDC00-\uDFFF]/.test(value.charAt(end))) end--;
        const text = value.slice(i, end);
        yield { key, text, snippet: excerpt(text), ...(anchorId && { anchorId }) };
        i = end;
      }
    }
  }
}

export class Search {
  constructor(private readonly store: DocumentStore, private readonly provider?: EmbeddingProvider,
      private readonly readingOrigin?: () => string) {}

  private project(actor: Actor, input: SearchInput, hybrid: boolean) {
    const grant = typeof actor === 'string' ? undefined : actor.authorize();
    const library = this.store.library(typeof actor === 'string' ? actor : grant!.owner);
    if (!library) throw new PageError('missing');
    const stamp = hybrid ? this.stamp(library) : undefined;
    const { tree, searchIndex, sources } = this.store;
    const visible = grant ? new Visibility(tree.topology(library, grant.id), grant.access)
      : new Visibility(tree.snapshot(library).nodes.map(node => ({ ...node, setting: 'write' })), 'write');
    const pages = new Map(this.store.summaries(library, visible.candidates(undefined)).map(page => [page.id, page]));
    let documents = input.kind === 'source' ? [] : visible.candidates(input.rootId);
    const allowed = searchIndex.sourceIds(library, grant?.id ?? null);
    let materials = input.kind === 'document' || input.rootId || input.tag || input.property ? [] : allowed;
    if (input.related) {
      const { kind, id } = input.related;
      if (kind === 'document') {
        const page = pages.get(id);
        if (!page) throw new PageError('missing');
        const refs = references(this.store.references, library, id, page.version, page.version,
          grant ? visible : undefined, this.readingOrigin?.());
        const related = new Set([...refs.links, ...refs.backlinks].map(item => item.documentId));
        const evidence = new Set([...sources.sourceIds(library, id),
          ...sources.citations(library, id, page.version).map(item => item.sourceId)]);
        documents = documents.filter(doc => doc !== id && related.has(doc));
        materials = materials.filter(source => evidence.has(source));
      } else {
        if (!allowed.includes(id)) throw new PageError('missing');
        const linked = new Set(sources.documentIds(library, id));
        documents = documents.filter(doc => linked.has(doc)
          || sources.citations(library, doc, pages.get(doc)!.version).some(item => item.sourceId === id));
        materials = [];
      }
    }
    const matches = searchIndex.candidates(library, documents, materials, input.terms);
    const targets: SearchTarget[] = hybrid ? [
      ...documents.map(id => ({ kind: 'document' as const, id })),
      ...materials.map(id => ({ kind: 'source' as const, id })),
    ] : matches;
    const cards: Card[] = [];
    for (const target of targets) {
      const { id } = target;
      if (target.kind === 'document') {
        const page = this.store.read(library, id);
        if (!page || !accepts(page, input)) continue;
        cards.push(documentCard(page, pathFor(page, pages), this.store.references.anchors(library, id, page.version)));
      } else {
        const page = sources.get(library, id);
        if (!page) continue;
        const title = clean(page.title);
        const fields: Field[] = [{ name: 'title', value: title }, { name: 'body', value: clean(page.text) }];
        for (const value of [page.url, page.author, page.published]) fields.push({ name: 'origin', value: clean(value) });
        cards.push({ head: { kind: 'source', id, title, version: page.version }, fields,
          body: page.text, key: ref(target), anchors: [] });
      }
    }
    const scope = grant?.id ?? 'owner';
    const signature = hash([library, scope, cards.map(c => c.head)]);
    return { library, scope, cards, signature, stamp, grant, matches: new Set(matches.map(ref)) };
  }

  // The generation covers revisions and evidence. Independent document and
  // source grants have their own counters. Never expose these counters to clients.
  private stamp(library: string) {
    return [this.store.tree.version(library), this.store.sources.version(library), this.store.delivery.generation()].join(':');
  }

  async run(actor: Actor, body: unknown, signal: AbortSignal = new AbortController().signal, checkSession?: () => void): Promise<SearchResults> {
    const input = searchInput(body);
    const hybrid = input.mode === 'hybrid' && !!input.query;
    const checkRequest = () => {
      signal.throwIfAborted();
      checkSession?.();
    };
    checkRequest();
    const initial = this.project(actor, input, hybrid && !!this.provider);
    const { cards, matches, scope, signature, library, grant } = initial;
    let semantic: SearchResults['semantic'] = hybrid ? 'disabled' : 'off';
    let suggestions: Awaited<ReturnType<typeof similar>> | undefined;
    if (hybrid && this.provider) {
      let stamp = initial.stamp;
      const check = () => {
        checkRequest();
        if (typeof actor !== 'string') {
          const live = actor.authorize();
          if (live.id !== grant?.id || live.owner !== grant.owner || live.access !== grant.access) {
            throw new PageError('cursor_changed');
          }
        }
        if (this.stamp(library) === stamp) return;
        // A change elsewhere in the library need not invalidate this caller's view.
        const next = this.project(actor, input, true);
        if (next.signature !== signature) throw new PageError('cursor_changed');
        stamp = next.stamp;
      };
      suggestions = await similar(this.provider, this.store.searchIndex, library, scope, input, passages(cards), check, signal);
      check();
      semantic = suggestions.status;
    }
    const ranked = cards.flatMap(card => {
      const exact = matches.has(card.key) && literal(card, input);
      const suggestion = suggestions?.matches.get(card.key);
      if (exact) return [{ hit: exact.hit, score: exact.score + (suggestion?.score ?? 0) }];
      if (!suggestion) return [];
      const { snippet, anchorId } = suggestion.passage;
      const hit: SearchHit = { ...card.head, snippet, field: 'semantic', ...(anchorId && { anchorId }) };
      return [{ hit, score: suggestion.score }];
    }).sort((a, b) => b.score - a.score || ref(a.hit).localeCompare(ref(b.hit), 'en'));
    const { cursor, limit, ...criteria } = input;
    // Indexing progress and model availability can change without changing the ordered, visible hits.
    const view = hash([criteria, library, scope, ranked.map(r => r.hit)]);
    let offset = 0;
    if (cursor) {
      const match = /^([1-9]\d{0,9})_([A-Za-z0-9_-]{43})$/.exec(cursor);
      if (!match) throw new PageError('invalid');
      if (match[2] !== view) throw new PageError('cursor_changed');
      offset = Number(match[1]);
      if (offset >= ranked.length) throw new PageError('invalid');
    }
    return { items: ranked.slice(offset, offset + limit).map(r => r.hit), total: ranked.length, semantic,
      next: offset + limit < ranked.length ? (offset + limit) + '_' + view : null };
  }
}
