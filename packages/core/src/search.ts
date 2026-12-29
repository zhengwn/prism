import { createHash } from 'node:crypto';
import {
  filterDocumentTargets, searchHighlights, type DocumentAnchor, type DocumentRef, type PageMetadata, type PageSummary,
  type SearchHit, type SearchResults, type SearchTarget,
} from '@prism/contracts';
import type { Actor } from './access.js';
import { AgentError, type AgentSession } from './agents.js';
import { contextStart } from './search-excerpt.js';
import { searchContext, searchContextLimits } from './search-context.js';
import type { SourceStore } from './sources.js';
import type { DeliveryStore } from './delivery.js';
import type { PageStore } from './page-store.js';
import { PageError } from './page-input.js';
import { references, type ReferenceStore } from './references.js';
import { normalize, searchInput, type SearchInput } from './search-input.js';
import { balancedPassages, semanticBoost, similar, type EmbeddingProvider, type Passage, type VectorCache } from './semantic.js';
import { approximateTerms, chinesePlan, materialStatus, statusAdjustment, type ChinesePlan } from './chinese-search.js';
import { Visibility, type TreeStore, type VisibilityStore } from './visibility.js';

export interface SearchIndex extends VectorCache {
  // Only an unrestricted owner query may use null to select all live heads of a kind.
  candidates(library: string, documents: string[] | null, sources: string[] | null,
    terms: { normalized: string[]; alternatives?: string[][] },
    fieldTerms?: string[]): SearchTarget[];
  metadata(library: string, documents: string[]): Iterable<PageMetadata & { id: string }>;
  bodies(library: string, documents: string[]): Iterable<IndexedPage>;
  paragraphs(library: string, id: string, version: number): Paragraph[];
  sourceIds(library: string, agent: string | null): string[];
}
type SearchStore = VisibilityStore & Pick<PageStore, 'snapshot' | 'inTransaction' | 'library' | 'read' | 'summaries' | 'ancestors'> & {
  searchIndex: SearchIndex;
  references: Omit<ReferenceStore, 'index'>;
  tree: Pick<TreeStore, 'topology' | 'snapshot' | 'version'>;
  sources: Pick<SourceStore, 'sourceIds' | 'documentIds' | 'citations' | 'head' | 'get' | 'version'>;
  delivery: Pick<DeliveryStore, 'generation'>;
};
type Heading = Pick<PageSummary, 'id' | 'parentId' | 'title' | 'version'>;
type IndexedPage = Heading & PageMetadata & { markdown: string };
type Paragraph = Pick<DocumentAnchor, 'id' | 'start' | 'end'>;
type Field = { name: Exclude<SearchHit['field'], 'semantic' | 'relation'>; value: string };
type Card = {
  key: string; head: Omit<SearchHit, 'snippet' | 'field'>; fields: Field[];
  body: string; paragraphs?: () => Paragraph[]; status: ReturnType<typeof materialStatus>;
};
const weights = { title: 9, tag: 6, property: 5, origin: 4, body: 3 };
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('base64url');
const clean = (value: string) => filterDocumentTargets(value);
const ref = (item: SearchTarget) => item.kind + ':' + item.id;

// Preserve the exact JSON bytes of [...prefix, rows] without allocating one
// string containing every matching document's full path.
function hashRows(prefix: unknown[], rows: object[]) {
  const digest = createHash('sha256').update(JSON.stringify(prefix).slice(0, -1) + ',[');
  for (let i = 0; i < rows.length; i++) {
    digest.update((i ? ',' : '') + JSON.stringify(rows[i]));
  }
  return digest.update(']]').digest('base64url');
}

// Preserve the original spelling of the field that satisfied the filter. A tag or
// another property's name/value can normalize to the same text.
function matchedFilter(page: PageMetadata, input: SearchInput): Field | undefined {
  const { tag, property } = input;
  if (tag) {
    const match = page.tags?.find(value => normalize(clean(value)) === normalize(tag));
    if (!match) return;
    if (!property) return { name: 'tag', value: clean(match) };
  }
  if (property) {
    const match = page.properties?.find(item => normalize(clean(item.name)) === normalize(property.name)
      && (!property.state || property.state === item.state)
      && (!property.value || (item.state === 'value' && normalize(clean(item.value)) === normalize(property.value))));
    if (match) return { name: 'property', value: clean(property.value && match.state === 'value' ? match.value : match.name) };
  }
}

// Keep each ancestor once. Only the owner can load missing parents. For agents
// the first missing parent is the boundary of the visible subtree.
function pathResolver(pages: Map<string, Heading>, load?: (parent: string) => DocumentRef[]) {
  const links = new Map<string, { item: DocumentRef; parent: string | null }>();
  const paths = new Map<string, DocumentRef[]>();
  function remember(item: DocumentRef, parent: string | null) {
    if (!links.has(item.id)) links.set(item.id, { item: { id: item.id, title: clean(item.title) }, parent });
  }
  return (page: Heading) => {
    if (load) remember(page, page.parentId);
    if (!page.parentId) return [];
    const cached = paths.get(page.parentId);
    if (cached) return cached;
    const path: DocumentRef[] = [];
    let id: string | null = page.parentId;
    while (id) {
      if (!links.has(id)) {
        if (load) {
          let parent: string | null = null;
          for (const ancestor of load(id)) {
            remember(ancestor, parent);
            parent = ancestor.id;
          }
        } else {
          const ancestor = pages.get(id);
          if (!ancestor) break;
          remember(ancestor, ancestor.parentId);
        }
      }
      const link = links.get(id);
      if (!link || path.length >= links.size) throw new Error('Invalid document hierarchy.');
      path.push(link.item);
      id = link.parent;
    }
    paths.set(page.parentId, path.reverse());
    return path;
  };
}

function documentCard(page: IndexedPage, path: DocumentRef[], paragraphs: () => Paragraph[]): Card {
  const { id, version } = page;
  const title = clean(page.title);
  const fields: Field[] = [{ name: 'title', value: title }];
  for (const tag of page.tags ?? []) fields.push({ name: 'tag', value: clean(tag) });
  for (const item of page.properties ?? []) {
    fields.push({ name: 'property', value: clean(item.name) });
    fields.push({ name: 'property', value: item.state === 'value' ? clean(item.value) : item.state });
  }
  fields.push({ name: 'body', value: clean(page.markdown) });
  const labels = fields.filter(field => field.name === 'tag').map(field => field.value);
  for (const item of page.properties ?? []) {
    if (item.state === 'value' && /^(?:状态|版本状态|有效性|status)$/iu.test(item.name)) labels.push(clean(item.value));
  }
  const status = materialStatus(title, labels);
  return { head: { kind: 'document', id, title, version, path, ...(status === 'historical' && { historical: true as const }) },
    key: 'document:' + id, fields, paragraphs, body: page.markdown, status };
}

// Cap fragments on code point boundaries, including snippets for Chinese and mixed-script matches.
const snippetSize = 250;

function excerpt(value: string) {
  return value.length <= snippetSize ? value : Array.from(value.slice(0, 2 * snippetSize)).slice(0, snippetSize).join('');
}

// Paragraph positions refer to the unmasked source. Compare them with the intervening
// headings, code and other text, never with the union of terms in separate paragraphs.
function* fragments(card: Card, field: Field, full: boolean): Generator<{ value: string; anchorId?: string }> {
  const paragraphs = field.name === 'body' ? card.paragraphs?.() ?? [] : [];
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

function literal(card: Card, input: SearchInput, foldedFields?: string[]) {
  const { terms, query } = input;
  const phrase = normalize(query);
  const matched = new Set<string>();
  let selection: { field: Field['name']; snippet: string; coverage: number; weight: number; anchorId?: string } | undefined;
  let score = 0;
  const compact = terms.length > 1 && /\p{Script=Han}/u.test(phrase) ? terms.join('') : '';
  let supportingFields = 0;
  for (const [index, field] of card.fields.entries()) {
    const text = foldedFields?.[index] ?? normalize(field.value);
    const matches = terms.filter(term => text.includes(term));
    if (!matches.length) continue;
    supportingFields += weights[field.name];
    for (const term of matches) matched.add(term);
    const full = text.includes(phrase);
    // Ranking uses complete fields. Only the excerpt competes on visible coverage.
    const weight = weights[field.name] + (text === phrase ? 20 : full ? 5 : 0);
    score = Math.max(score, weight + matches.length + (compact && !full && text.includes(compact) ? 4 : 0));
    const maximum = matches.length + Number(full);
    if (selection && maximum < selection.coverage + Number(weight <= selection.weight)) continue;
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
    // A single excerpt explaining several concepts beats a partial title
    // backed by scattered mentions. Do not count repeated occurrences.
    const proximity = compact ? Math.min(2, Math.max(0, selection.coverage - 2) / 2) : 0;
    score = Math.max(2, score + statusAdjustment(card.status, phrase)) + Math.min(1.5, supportingFields / 20) + proximity;
    return { hit: { ...card.head, field, snippet, ...(anchorId && { anchorId }) }, score };
  }
  const hit: SearchHit = { ...card.head, field: input.related ? 'relation' : 'body',
    snippet: excerpt(clean(card.body) || card.head.title) };
  return { hit, score };
}

type Ranked = { hit: SearchHit; score: number };

function approximate(card: Card, input: SearchInput, plan: ChinesePlan): Ranked | undefined {
  const fields = card.fields.map(field => normalize(field.value));
  const match = approximateTerms(plan, fields, card.head.path);
  if (!match) return;
  const ranked = literal(card, { ...input, terms: match.matches }, fields);
  if (!ranked) return;
  const matchedTerms = searchHighlights(ranked.hit.snippet, match.matches);
  return { hit: { ...ranked.hit, matchedTerms }, score: ranked.score + match.bonus };
}

function* passages(cards: Card[]): Generator<Passage> {
  for (const { key, head, body, paragraphs: readParagraphs } of cards) {
    const title = head.title;
    yield { key, text: title, snippet: title };
    if (!body) continue;
    const paragraphs = readParagraphs?.() ?? [];
    let index = 0;
    let maskedDelta = 0;
    for (const block of body.matchAll(/[^\r\n]+/gu)) {
      const masked = clean(block[0]);
      const start = block.index + maskedDelta + masked.length - masked.trimStart().length;
      maskedDelta += masked.length - block[0].length;
      const value = masked.trim();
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
        yield { key, text, snippet: excerpt(text), bodyOffset: start + i, ...(anchorId && { anchorId }) };
        i = end;
      }
    }
  }
}

function page(input: SearchInput, semantic: SearchResults['semantic'], view: string, total: number,
    read: (start: number, end: number) => SearchHit[], expanded = false): SearchResults {
  const { cursor, limit } = input;
  let offset = 0;
  if (cursor) {
    const match = /^([1-9]\d{0,9})_([A-Za-z0-9_-]{43})$/.exec(cursor);
    if (!match) throw new PageError('invalid');
    if (match[2] !== view) throw new PageError('cursor_changed');
    offset = Number(match[1]);
    if (offset >= total) throw new PageError('invalid');
  }
  return { items: read(offset, offset + limit), total, semantic, ...(expanded && { expanded: true as const }),
    next: offset + limit < total ? (offset + limit) + '_' + view : null };
}

const MiB = 1024 * 1024;
type Ranking = { view: string; rows: string[]; compact: boolean; bytes: number; expanded: boolean };

export class Search {
  // Small results retain serialized hits. For broad text searches keep only
  // ordered IDs and reconstruct one page at a time within the same total budget.
  private readonly continuations = new Map<string, Ranking>();

  constructor(private readonly store: SearchStore, private readonly provider?: EmbeddingProvider,
      private readonly readingOrigin?: () => string) {}

  private remember(key: string, view: string, hits: SearchHit[], allowCompact: boolean, expanded: boolean) {
    let bytes = 0;
    let compact = false;
    const rows: string[] = [];
    for (const hit of hits) {
      const row = JSON.stringify(hit);
      bytes += Buffer.byteLength(row);
      if (bytes > MiB) {
        if (!allowCompact) return;
        compact = true;
        break;
      }
      rows.push(row);
    }
    if (compact) {
      rows.length = 0;
      bytes = 0;
      for (const hit of hits) {
        const row = (hit.kind === 'document' ? 'd' : 's') + hit.id;
        bytes += Buffer.byteLength(row);
        if (bytes > 4 * MiB) return;
        rows.push(row);
      }
    }
    this.continuations.delete(key);
    let used = bytes;
    for (const entry of this.continuations.values()) used += entry.bytes;
    for (const [old, entry] of this.continuations) {
      if (this.continuations.size < 4 && used <= 4 * MiB) break;
      this.continuations.delete(old);
      used -= entry.bytes;
    }
    this.continuations.set(key, { view, rows, compact, bytes, expanded });
  }

  private scope(actor: Actor, input: SearchInput) {
    const grant = typeof actor === 'string' ? undefined : actor.authorize();
    const library = this.store.library(typeof actor === 'string' ? actor : grant!.owner);
    if (!library) throw new PageError('missing');
    const stamp = this.stamp(library);
    const { tree, searchIndex } = this.store;
    // The owner has no hidden ancestors. For unscoped text searches the database
    // can select the live library directly, and only matching paths need titles.
    const unrestricted = !grant && !input.rootId && !input.related;
    const whole = unrestricted && !(input.mode === 'hybrid' && input.query && this.provider);
    const needsTree = !whole && (input.kind !== 'source' || input.related?.kind === 'document');
    const nodes = needsTree && !grant ? tree.snapshot(library).nodes : [];
    const visible = needsTree && grant ? new Visibility(tree.topology(library, grant.id), grant.access)
      : new Visibility(nodes.map(node => ({ ...node, setting: 'write' })), 'write');
    const documents = input.kind === 'source' ? [] : visible.candidates(input.rootId);
    const includeSources = input.kind !== 'document' && !input.rootId && !input.tag && !input.property;
    const allowed = !whole && (includeSources || input.related?.kind === 'source') ? searchIndex.sourceIds(library, grant?.id ?? null) : [];
    if (input.related?.kind === 'source' && !allowed.includes(input.related.id)) throw new PageError('missing');
    if (input.related?.kind === 'document') visible.access(input.related.id);
    const origin = input.related?.kind === 'document' ? this.readingOrigin?.() : undefined;
    return { library, scope: grant?.id ?? 'owner', grant, stamp, nodes, visible, origin, documents, whole, unrestricted, includeSources,
      materials: includeSources ? allowed : [] };
  }

  // Resolve the visible graph only once per snapshot, even if a literal
  // miss needs a second FTS query. Never carry this across a model wait.
  private narrow(context: ReturnType<Search['scope']>, input: SearchInput) {
    const { sources } = this.store;
    const { library, grant, nodes, visible, origin } = context;
    let { documents, materials } = context;
    const ids = input.kind !== 'source' ? visible.candidates(undefined)
      : input.related?.kind === 'document' ? [input.related.id] : [];
    const summaries = grant && ids.length ? this.store.summaries(library, ids) : nodes;
    const pages = new Map(summaries.map(page => [page.id, page]));
    if (input.related) {
      const { kind, id } = input.related;
      if (kind === 'document') {
        const page = pages.get(id);
        if (!page) throw new PageError('missing');
        if (documents.length) {
          const refs = references(this.store.references, library, id, page.version, page.version,
            grant ? visible : undefined, origin);
          const related = new Set([...refs.links, ...refs.backlinks].map(item => item.documentId));
          documents = documents.filter(doc => doc !== id && related.has(doc));
        }
        if (materials.length) {
          const evidence = new Set([...sources.sourceIds(library, id),
            ...sources.citations(library, id, page.version).map(item => item.sourceId)]);
          materials = materials.filter(source => evidence.has(source));
        }
      } else {
        const linked = new Set(sources.documentIds(library, id));
        documents = documents.filter(doc => linked.has(doc)
          || sources.citations(library, doc, pages.get(doc)!.version).some(item => item.sourceId === id));
        materials = [];
      }
    }
    return { ...context, documents, materials, pages };
  }

  private project(context: ReturnType<Search['narrow']>, input: SearchInput, hybrid: boolean, selected?: SearchTarget[],
      expansion?: ChinesePlan) {
    const { searchIndex, sources } = this.store;
    const { library, scope, whole, includeSources, documents, materials, pages } = context;
    const fields = [input.tag, input.property?.name, input.property?.value].filter((v): v is string => !!v);
    const terms = expansion ? { normalized: expansion.required, alternatives: expansion.alternatives } : { normalized: input.terms };
    const matches = selected ?? (context.unrestricted
      ? searchIndex.candidates(library, input.kind === 'source' ? [] : null, includeSources ? null : [], terms, fields)
      : searchIndex.candidates(library, documents, materials, terms));
    const targets: SearchTarget[] = hybrid ? [
      ...documents.map(id => ({ kind: 'document' as const, id })),
      ...materials.map(id => ({ kind: 'source' as const, id })),
    ] : matches;
    const filtered = new Map<string, { metadata: PageMetadata; field: Field }>();
    const hasFilter = input.tag || input.property;
    if (hasFilter) {
      // Metadata filters apply to documents only. Match normalized, masked values
      // in core for identical behavior on text and hybrid requests.
      for (const item of searchIndex.metadata(library, targets.map(target => target.id))) {
        const field = matchedFilter(item, input);
        if (field) filtered.set(item.id, { metadata: item, field });
      }
      if (whole && !input.query && filtered.size) {
        for (const item of this.store.summaries(library, [...filtered.keys()])) pages.set(item.id, item);
      }
    }
    const path = pathResolver(pages, whole ? parent => this.store.ancestors(library, parent) : undefined);
    const cards: Card[] = [];
    const ranked: Ranked[] = [];
    function collect(card: Card, filterOnly?: Field) {
      if (filterOnly) {
        ranked.push({ hit: { ...card.head, field: filterOnly.name, snippet: excerpt(filterOnly.value) }, score: 0 });
      } else if (hybrid) cards.push(card);
      else {
        // Discard the full Markdown, metadata and anchors as soon as the excerpt is known.
        const match = expansion ? approximate(card, input, expansion) : literal(card, input);
        if (match) ranked.push(match);
      }
    }
    // Beyond one maximum-sized page avoid one full detail query per hit.
    // Paged ID replays keep their original (possibly mixed-kind) ranking order.
    const stream = whole && !selected && targets.length > 50 && (!hasFilter || !!input.query);
    if (stream) {
      const ids = targets.filter(item => item.kind === 'document' && (!hasFilter || filtered.has(item.id))).map(item => item.id);
      if (ids.length) for (const row of searchIndex.bodies(library, ids)) {
        collect(documentCard(row, path(row), () => searchIndex.paragraphs(library, row.id, row.version)));
      }
    }
    for (const target of targets) {
      const { id } = target;
      if (target.kind === 'document') {
        if (stream || (hasFilter && !filtered.has(id))) continue;
        const filterOnly = !input.query ? filtered.get(id) : undefined;
        const page = filterOnly
          ? { ...pages.get(id)!, ...filterOnly.metadata, markdown: '' }
          : this.store.read(library, id);
        if (!page) continue;
        let paragraphs: Paragraph[] | undefined;
        collect(documentCard(page, path(page),
          () => paragraphs ??= this.store.references.anchors(library, id, page.version).filter(item => item.kind === 'paragraph')),
          filterOnly?.field);
      } else {
        const page = sources.get(library, id);
        if (!page) continue;
        const title = clean(page.title);
        const fields: Field[] = [{ name: 'title', value: title }, { name: 'body', value: clean(page.text) }];
        for (const value of [page.url, page.author, page.published]) fields.push({ name: 'origin', value: clean(value) });
        const status = materialStatus(title);
        collect({ head: { kind: 'source', id, title, version: page.version, ...(status === 'historical' && { historical: true as const }) },
          fields, status,
          body: page.text, key: ref(target) });
      }
    }
    const signature = hybrid ? hashRows([library, scope], cards.map(c => c.head)) : undefined;
    return { cards, ranked, signature, matches: new Set(hybrid ? matches.map(ref) : []) };
  }

  // The generation covers revisions and evidence. Independent document and
  // source grants have their own counters. Never expose these counters to clients.
  private stamp(library: string) {
    return [this.store.tree.version(library), this.store.sources.version(library), this.store.delivery.generation()].join(':');
  }

  async run(actor: Actor, body: unknown, signal: AbortSignal = new AbortController().signal, checkSession?: () => void): Promise<SearchResults> {
    return this.perform(actor, searchInput(body), signal, checkSession);
  }

  async withContext(actor: AgentSession, body: unknown, chars: number,
      signal: AbortSignal = new AbortController().signal): Promise<SearchResults> {
    if (typeof actor === 'string') throw new AgentError('forbidden');
    const input = searchInput(body, searchContextLimits.defaultItems);
    if (!Number.isSafeInteger(chars) || chars < 1 || chars > searchContextLimits.chars ||
        input.limit > searchContextLimits.items) throw new PageError('invalid');
    return this.perform(actor, input, signal, undefined, chars);
  }

  private async perform(actor: Actor, input: SearchInput, signal: AbortSignal, checkSession?: () => void,
      contextChars?: number): Promise<SearchResults> {
    const hybrid = input.mode === 'hybrid' && !!input.query;
    const checkRequest = () => {
      signal.throwIfAborted();
      checkSession?.();
    };
    const { cursor, limit, ...filters } = input;
    const criteria = contextChars ? { ...filters, contextChars } : filters;
    let suggestions: Awaited<ReturnType<typeof similar>> | undefined;
    const enrich = (result: SearchResults, library: string, scope: string) => {
      if (!contextChars) return result;
      checkRequest();
      return searchContext(this.store, actor, library, scope, result, input, contextChars,
        hit => suggestions?.matches.get(ref(hit))?.passage);
    };
    const finish = (ranked: Ranked[], library: string, scope: string, key: string | undefined,
        semantic: SearchResults['semantic']) => {
      ranked.sort((a, b) => b.score - a.score || ref(a.hit).localeCompare(ref(b.hit), 'en'));
      // Indexing progress and model availability can change without changing the ordered, visible hits.
      const hits = ranked.map(r => r.hit);
      const view = hashRows([criteria, library, scope], hits);
      const expanded = hits.some(hit => hit.matchedTerms !== undefined);
      const result = page(input, semantic, view, hits.length, (start, end) => hits.slice(start, end), expanded);
      if (key && hits.length > limit) this.remember(key, view, hits, !input.related, expanded);
      return enrich(result, library, scope);
    };
    // A nested read can observe uncommitted changes. Its generation counters
    // may be reused after a rollback, so it cannot read or populate this cache.
    const cacheable = !hybrid && !this.store.inTransaction();
    // A concurrent save must not pair the previous title and version with new tags,
    // Markdown or anchors. Release the snapshot before contacting the model.
    const initial = this.store.snapshot(() => {
      checkRequest();
      const context = this.scope(actor, input);
      const { scope, library, grant, stamp, documents, materials, origin } = context;
      // Revalidate the live identity and both sets of allowed IDs before any cache hit.
      const key = cacheable ? hash([criteria, library, scope, grant?.access, stamp, documents, materials, origin]) : undefined;
      const saved = cursor && key && this.continuations.get(key);
      if (saved) return { cached: enrich(page(input, 'off', saved.view, saved.rows.length, (start, end) => {
        const rows = saved.rows.slice(start, end);
        if (!saved.compact) return rows.map(row => JSON.parse(row) as SearchHit);
        const targets = rows.map((row): SearchTarget => ({
          kind: row[0] === 'd' ? 'document' : 'source', id: row.slice(1),
        }));
        const { ranked } = this.project(this.narrow(context, input), input, false, targets,
          saved.expanded ? chinesePlan(input.terms) : undefined);
        if (ranked.length !== rows.length) throw new PageError('cursor_changed');
        return ranked.map(item => item.hit);
      }, saved.expanded), library, scope) };
      const withPassages = hybrid && !!this.provider;
      const narrowed = this.narrow(context, input);
      const { cards, matches, signature, ranked } = this.project(narrowed, input, withPassages);
      const literals: (Ranked | undefined)[] = cards.map(card => {
        if (card.body) card.paragraphs?.();
        return matches.has(card.key) ? literal(card, input) : undefined;
      });
      // Decide only after all access, relationship and metadata filters. A
      // hidden literal match can never suppress another reader's fallback.
      if (!input.strict && !ranked.length && !literals.some(Boolean)) {
        const plan = chinesePlan(input.terms);
        if (plan && withPassages) cards.forEach((card, i) => { literals[i] = approximate(card, input, plan); });
        else if (plan) {
          const fallback = this.project(narrowed, input, false, undefined, plan);
          for (const match of fallback.ranked) ranked.push(match);
        }
      }
      if (contextChars && !withPassages) {
        return { cached: finish(ranked, library, scope, key, hybrid ? 'disabled' : 'off') };
      }
      return { key, scope, library, grant, stamp, cards, signature, literals, ranked };
    });
    if (initial.cached) return initial.cached;
    const { key, scope, library, grant, cards, signature, literals, ranked } = initial;
    let semantic: SearchResults['semantic'] = hybrid ? 'disabled' : 'off';
    let finalCheck: (() => void) | undefined;
    let stamp = initial.stamp;
    if (hybrid && this.provider) {
      const check = () => this.store.snapshot(() => {
        checkRequest();
        if (typeof actor !== 'string') {
          const live = actor.authorize();
          if (live.id !== grant?.id || live.owner !== grant.owner || live.access !== grant.access) {
            throw new PageError('cursor_changed');
          }
        }
        if (this.stamp(library) === stamp) return;
        // A change elsewhere in the library need not invalidate this caller's view.
        const live = this.scope(actor, input);
        const next = this.project(this.narrow(live, input), input, true);
        if (next.signature !== signature) throw new PageError('cursor_changed');
        stamp = live.stamp;
      });
      const ordered = balancedPassages(cards, card => passages([card]));
      suggestions = await similar(this.provider, this.store.searchIndex, library, scope, input, ordered, check, signal);
      if (contextChars) finalCheck = check;
      else check();
      semantic = suggestions.status;
    }
    cards.forEach((card, index) => {
      const exact = literals[index];
      const suggestion = suggestions?.matches.get(card.key);
      if (exact) {
        ranked.push({ hit: exact.hit, score: exact.score + semanticBoost(suggestion?.score ?? 0) });
        return;
      }
      if (!suggestion) return;
      const { snippet, anchorId } = suggestion.passage;
      const hit: SearchHit = { ...card.head, snippet, field: 'semantic', ...(anchorId && { anchorId }) };
      ranked.push({ hit, score: suggestion.score });
    });
    if (!contextChars) return finish(ranked, library, scope, key, semantic);
    return this.store.snapshot(() => {
      // Revalidate the visible view and fetch the selected evidence without
      // a second transaction in between. Other branches may have changed.
      finalCheck?.();
      return finish(ranked, library, scope, key, semantic);
    });
  }
}
