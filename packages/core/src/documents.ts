import { createHash, randomUUID } from 'node:crypto';
import {
  type Proposal, sourceLimits, markdownBytes, titleLimit, restoreReasonLimit, type LibraryPage, type PageSummary, type Children, type HistoricalPage, type RevisionList,
} from '@prism/contracts';
import { AgentError, type AgentGrant, type AgentSession } from './agents.js';
import { identifier, PageError } from './page-input.js';
import { originalNames, originalProperties, originalText } from './projected-input.js';
import { DocumentTree, Visibility, type TreeStore } from './tree.js';

import { Templates, metadataInput, metadataSnapshot, type TemplateStore } from './templates.js';
import { lookup, references, type ReferenceStore } from './references.js';

import { Attachments, uploadIds, type AttachmentStore } from './attachments.js';
import type { DeliveryStore, ObjectBackend } from './delivery.js';
import { Reviews, type ReviewStore } from './reviews.js';
import { paragraphInput, editParagraph } from './paragraphs.js';
import { Skills, type SkillStore } from './skills.js';
import { Search, type SearchIndex } from './search.js';
import type { EmbeddingProvider } from './semantic.js';
import { Trash, type TrashStore } from './trash.js';
import { Sources, citationInput, type SourceStore } from './sources.js';

export { PageError };

type Actor = string | AgentSession;
type Scope = { owner: string; library: string } & (
  { grant?: never; visibility?: never } | { grant: AgentGrant; visibility: Visibility }
);

export interface DocumentStore {
  transaction<T>(operation: () => T): T;
  library(ownerId: string): string | undefined;
  read(library: string, id: string, version?: number): LibraryPage | undefined;
  history(library: string, id: string, before: number | null, limit: number): RevisionList['items'];
  recordRestore(library: string, id: string, version: number, sourceVersion: number, reason: string): void;
  children(library: string, parent: string | null, after: string | null, limit: number): Children['items'];
  replay(library: string, request: string): { id: string; version: number; fingerprint: string } | undefined;
  delivery: DeliveryStore;
  reviews: ReviewStore;
  skills: SkillStore;
  searchIndex: SearchIndex;
  trash: TrashStore;
  sources: SourceStore;
  attachments: AttachmentStore;
  tree: TreeStore;
  references: ReferenceStore;
  templates: TemplateStore;
  summaries(library: string, ids: string[]): PageSummary[];
  search(library: string, ids: string[], query: string, cursor: string | null, limit: number): {
    documentId: string; title: string; revision: number; snippet: string;
  }[];
  append(library: string, page: LibraryPage, request: string, fingerprint: string, owner: string, agent: string | null): void;
}

function versionNumber(value: unknown) {
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new PageError('invalid');
  }
  return Number(value);
}

function pageInput(body: unknown, creating: boolean, agent = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PageError('invalid');
  const allowed = ['requestId', 'baseVersion', 'title', 'markdown', 'tags', 'properties', 'uploadIds', 'citation'];
  if (!agent || creating) allowed.push('template');
  if (creating) allowed.push('parentId');
  if (agent && !creating) allowed.push('append', 'replace');
  if (Object.keys(body).some(k => !allowed.includes(k))) throw new PageError('invalid');
  const { requestId, baseVersion, title, markdown, parentId, append, uploadIds: uploads, citation } = body as Record<string, unknown>;
  if (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion)
      || (creating ? baseVersion !== 0 : baseVersion < 1)) throw new PageError('invalid');
  const metadata = metadataInput(body as Record<string, unknown>);
  const files = uploadIds(uploads);
  const replace = 'replace' in body && body.replace !== undefined ? paragraphInput(body.replace) : undefined;
  if (replace && (markdown !== undefined || append !== undefined)) throw new PageError('invalid');
  if (title === undefined && ((creating && !(agent && metadata.template))
      || (markdown === undefined && append === undefined && !replace && !files.length && citation === undefined && !Object.keys(metadata).length))) {
    throw new PageError('invalid');
  }
  if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > titleLimit
      || /[\p{Cc}\p{Cs}]/u.test(title))) throw new PageError('invalid');
  if (markdown !== undefined && (typeof markdown !== 'string' || /\p{Cs}/u.test(markdown)
      || markdown.includes('\0') || Buffer.byteLength(markdown) > markdownBytes)) throw new PageError('invalid');
  if (append !== undefined && (markdown !== undefined || typeof append !== 'string' || !append
      || /\p{Cs}/u.test(append) || append.includes('\0') || Buffer.byteLength(append) > markdownBytes)) {
    throw new PageError('invalid');
  }
  return { requestId: identifier(requestId), baseVersion, title: title?.trim(), markdown, append,
    ...(replace && { replace }), ...(files.length && { uploadIds: files }), ...(citation !== undefined && { citation: citationInput(citation) }),
    parentId: parentId == null ? null : identifier(parentId), ...metadata };
}

export class Documents {
  readonly tree: DocumentTree;
  readonly templates: Templates;

  readonly attachments: Attachments;
  readonly sources: Sources;
  readonly trash: Trash;
  readonly discovery: Search;
  readonly skills: Skills;
  readonly reviews: Reviews;

  constructor(private readonly store: DocumentStore, maxBytes?: number, embedding?: EmbeddingProvider, backend?: ObjectBackend,
      private readonly readingOrigin?: () => string) {
    this.tree = new DocumentTree(store);
    this.trash = new Trash(store);
    this.skills = new Skills(store);
    this.reviews = new Reviews(store, (owner, proposal) => {
      const creating = proposal.kind === 'child';
      const requestId = proposal.id;
      const raw = creating
        ? { requestId, title: proposal.title, markdown: proposal.markdown, baseVersion: 0, parentId: proposal.documentId }
        : { requestId, replace: { anchorId: proposal.anchorId, markdown: proposal.markdown }, baseVersion: proposal.baseVersion };
      return this.commit(owner, creating ? null : proposal.documentId, pageInput(raw, creating, true), proposal);
    });
    this.discovery = new Search(store, embedding, readingOrigin);
    this.templates = new Templates(store);
    this.attachments = new Attachments(store, maxBytes, backend);
    this.sources = new Sources(store, this.tree, this.attachments);
  }

  private scope(actor: Actor): Scope {
    const identity = typeof actor === 'string' ? { owner: actor } : actor.authorize();
    const { owner } = identity;
    const library = this.store.library(owner);
    if (!library) throw new PageError('missing');
    if (!('id' in identity)) return { library, owner };
    const visibility = Visibility.forAgent(this.store, library, identity.id, identity.access);
    return { library, owner, grant: identity, visibility };
  }

  private page({ library, visibility, grant }: Scope, id: string, version?: number) {
    identifier(id);
    visibility?.access(id);
    const page = this.store.read(library, id, version);
    if (!page) throw new PageError('missing');
    const attachments = this.store.attachments.list(library, 'document', id, page.version);
    if (attachments.length) page.attachments = attachments.map(file => ({ ...file, name: visibility?.text(file.name) ?? file.name }));
    const citations = this.store.sources.citations(library, id, page.version).filter(item =>
      !grant || this.store.sources.access(library, item.sourceId, grant.id) !== 'none');
    if (citations.length) page.citations = citations.map(item => visibility ? { ...item, locator: visibility.text(item.locator),
      ...(item.quote && { quote: visibility.text(item.quote) }) } : item);
    return visibility ? { ...page, parentId: visibility.parent(page.parentId) } : page;
  }

  read(actor: Actor, id: string, anchorId?: string, expectedRevision?: number) {
    const scope = this.scope(actor);
    const page = this.page(scope, id);
    // A revision from search or a write receipt is a precondition. Never fetch history on its behalf.
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)) {
      throw new PageError('invalid');
    }
    const changed = expectedRevision !== undefined && expectedRevision !== page.version;
    if (!changed && anchorId !== undefined) {
      identifier(anchorId);
      const anchor = this.store.references.anchors(scope.library, id, page.version).find(item => item.id === anchorId);
      if (!anchor) throw new PageError('anchor_missing');
      page.markdown = page.markdown.slice(anchor.start, anchor.end);
    }
    if (scope.visibility) {
      const visible = scope.visibility;
      page.title = visible.text(page.title);
      page.markdown = visible.text(page.markdown);
      if (page.agentName) page.agentName = visible.text(page.agentName);
      if (page.tags) page.tags = page.tags.map(tag => visible.text(tag));
      if (page.properties) page.properties = page.properties.map(item => item.state === 'value'
        ? { name: visible.text(item.name), state: item.state, value: visible.text(item.value) }
        : { name: visible.text(item.name), state: item.state });
      delete page.template;
    }
    if (changed) throw new PageError('conflict', page);
    return page;
  }

  references(actor: Actor, id: string, query: Record<string, unknown> = {}) {
    if (Object.keys(query).some(key => key !== 'version')) throw new PageError('invalid');
    const scope = this.scope(actor);
    const current = this.page(scope, id);
    const revision = query.version === undefined ? current.version : versionNumber(query.version);
    if (revision !== current.version && (scope.grant || !this.store.references.target(scope.library, id, revision))) {
      throw new PageError('missing');
    }
    const origin = this.readingOrigin?.();
    const result = references(this.store.references, scope.library, id, revision, current.version, scope.visibility, origin);
    if (!scope.grant && origin) result.readingOrigin = origin;
    return result;
  }

  lookup(actor: Actor, query: Record<string, unknown>) {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    return lookup(this.store.tree, this.scope(actor).library, query);
  }

  history(actor: Actor, id: string, query: Record<string, unknown>): RevisionList {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    const before = query.before === undefined ? null : versionNumber(query.before);
    const limit = query.limit === undefined ? 30 : versionNumber(query.limit);
    if (limit > 100 || Object.keys(query).some(k => k !== 'before' && k !== 'limit')) throw new PageError('invalid');
    const scope = this.scope(actor);
    const items = this.store.history(scope.library, identifier(id), before, limit + 1);
    const current = before === null ? items[0] : this.store.history(scope.library, id, null, 1)[0];
    if (!current) throw new PageError('missing');
    const more = items.length > limit;
    if (more) items.pop();
    return { items, next: more ? items.at(-1)!.version : null, currentVersion: current.version };
  }

  revision(actor: Actor, id: string, version: string): HistoricalPage {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    const number = versionNumber(version);
    const scope = this.scope(actor);
    const current = this.page(scope, id);
    const page = current.version === number ? current : this.page(scope, id, number);
    const [entry] = this.store.history(scope.library, id, number + 1, 1);
    if (entry?.version !== number) throw new PageError('missing');
    return { ...page, ...entry, currentVersion: current.version,
      ...(this.readingOrigin && { readingOrigin: this.readingOrigin() }) };
  }

  restore(actor: Actor, id: string, body: unknown): LibraryPage {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(k => !['requestId', 'baseVersion', 'sourceVersion', 'reason'].includes(k))) {
      throw new PageError('invalid');
    }
    const { requestId, baseVersion, sourceVersion, reason = '' } = body as Record<string, unknown>;
    const request = identifier(requestId);
    if (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion)
        || typeof sourceVersion !== 'number' || !Number.isSafeInteger(sourceVersion)
        || sourceVersion < 1 || sourceVersion >= baseVersion
        || typeof reason !== 'string' || reason.length > restoreReasonLimit || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(reason)) {
      throw new PageError('invalid');
    }
    const fingerprint = createHash('sha256').update(JSON.stringify(['restore', id, baseVersion, sourceVersion, reason.trim()])).digest('hex');
    return this.store.transaction(() => {
      const scope = this.scope(actor);
      const current = this.page(scope, id);
      const saved = this.replay(scope, request, fingerprint);
      if (saved) return saved;
      if (current.version !== baseVersion) throw new PageError('conflict', current);
      const original = this.page(scope, id, sourceVersion);
      const page: LibraryPage = {
        id, parentId: current.parentId, createdAt: current.createdAt, updatedAt: Date.now(),
        authorId: actor, version: baseVersion + 1, title: original.title, markdown: original.markdown, ...metadataSnapshot(original),
      };
      this.store.append(scope.library, page, request, fingerprint, actor, null);
      this.store.templates.metadata(scope.library, id, page.version, page);
      this.store.references.index(scope.library, id, page.version, sourceVersion);
      this.store.recordRestore(scope.library, id, page.version, sourceVersion, reason.trim());
      this.attachments.bind(actor, scope.library, 'document', id, page.version, sourceVersion, []);
      this.store.sources.cite(scope.library, id, page.version, original.citations ?? []);
      return this.page(scope, id);
    });
  }

  private replay(scope: Scope, request: string, fingerprint: string, creating = false) {
    const previous = this.store.replay(scope.library, request);
    if (!previous) {
      if (this.store.tree.replay(scope.library, request)) throw new PageError('request_reused');
      return undefined;
    }
    scope.visibility?.access(previous.id);
    if (previous.fingerprint !== fingerprint) {
      // An owner who edited a new draft after losing the response must reconcile
      // with the already-created page, without submitting a second creation.
      const existing = creating && !scope.grant && previous.version === 1
        ? this.page(scope, previous.id) : undefined;
      throw new PageError('request_reused', existing);
    }
    return this.page(scope, previous.id, previous.version);
  }

  search(actor: AgentSession, query: string, rootId?: string, cursor?: string, limit = 10) {
    if (!query.trim() || query.length > 200 || query.includes('\0')
        || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new PageError('invalid');
    const scope = this.scope(actor);
    if (!scope.grant) throw new AgentError('unauthorized');
    const ids = scope.visibility.candidates(rootId === undefined ? undefined : identifier(rootId));
    if (cursor !== undefined && !ids.includes(identifier(cursor))) throw new PageError('missing');
    const items = this.store.search(scope.library, ids, query.trim(), cursor ?? null, limit + 1);
    const more = items.length > limit;
    if (more) items.pop();
    return { items, nextCursor: more ? items.at(-1)!.documentId : null };
  }

  list(actor: Actor, query: Record<string, unknown>): Children {
    const { parentId, after, limit = '50' } = query;
    if (Object.keys(query).some(k => !['parentId', 'after', 'limit'].includes(k))
        || typeof limit !== 'string' || !/^([1-9]\d?|100)$/.test(limit)) throw new PageError('invalid');
    const scope = this.scope(actor);
    const parent = parentId === undefined ? null : identifier(parentId);
    const cursor = after === undefined ? null : identifier(after);
    const size = Number(limit) + 1;
    let items: Children['items'];
    if (scope.visibility) {
      const { visibility } = scope;
      const ids = visibility.list(parent, cursor, size);
      items = this.store.summaries(scope.library, ids).map(item => ({
        ...item, title: visibility.text(item.title), parentId: parent,
        access: visibility.access(item.id), hasChildren: visibility.hasChildren(item.id),
      }));
    } else {
      if (parent) this.page(scope, parent);
      if (cursor && this.page(scope, cursor).parentId !== parent) throw new PageError('missing');
      items = this.store.children(scope.library, parent, cursor, size);
    }
    const more = items.length > Number(limit);
    if (more) items.pop();
    return { items, next: more ? items.at(-1)!.id : null };
  }

  write(actor: Actor, id: string | null, body: unknown): LibraryPage {
    const input = pageInput(body, id === null, typeof actor !== 'string');
    return this.attachments.transaction(() => this.commit(actor, id, input));
  }

  private commit(actor: Actor, id: string | null, input: ReturnType<typeof pageInput>, proposal?: Proposal) {
    const fingerprint = createHash('sha256').update(JSON.stringify([id, input])).digest('hex');
    // Resolve the live grant inside the write lock, even for an idempotent retry.
    const scope = this.scope(actor);
    const { library, grant, owner } = scope;
    const current = id === null ? null : this.page(scope, id);
    if (input.parentId) this.page(scope, input.parentId);
    if (grant) {
      const allowed = current
        ? scope.visibility.access(current.id) === 'write' && input.markdown === undefined
        : input.parentId !== null && scope.visibility.access(input.parentId) !== 'read';
      if (!allowed) throw new AgentError('forbidden');
    }

    // A colon cannot occur in owner request IDs. Rotation preserves the connection namespace.
    const request = proposal ? 'accepted:' + proposal.id : grant ? 'agent:' + grant.id + ':' + input.requestId : input.requestId;
    if (input.citation) {
      const { sourceId, snapshot, quote } = input.citation;
      const source = this.sources.read(actor, sourceId, snapshot);
      if (quote && (!source.text.includes(quote) || !this.store.sources.get(library, sourceId, snapshot)?.text.includes(quote))) {
        throw new PageError('invalid');
      }
    }
    const previous = this.replay(scope, request, fingerprint, id === null);
    if (previous) return previous;
    if (current && current.version !== input.baseVersion) throw new PageError('conflict', current);
    // Replay fingerprints describe the submitted projection, not hidden values or later grants.
    if (current && scope.visibility) {
      const visible = scope.visibility;
      if (input.title !== undefined) input.title = originalText(visible, input.title, current.title);
      if (input.tags) input.tags = originalNames(visible, input.tags, current.tags ?? []);
      if (input.properties) input.properties = originalProperties(visible, input.properties, current.properties ?? []);
    }
    const template = input.template && this.store.templates.get(library, grant?.id ?? null, input.template.id, input.template.version);
    if (input.template && !template) throw new PageError('missing');
    // Web saves include the existing template pointer even after all fields were removed.
    const defaults = template && (template.id !== current?.template?.id || template.version !== current.template.version)
      ? template.fields : [];
    const markdown = input.replace
      ? editParagraph(this.store, library, current!, input.replace, scope.visibility).markdown
      : input.append === undefined
      ? input.markdown ?? current?.markdown ?? template?.markdown ?? ''
      : current!.markdown + input.append;
    if (Buffer.byteLength(markdown) > markdownBytes) throw new PageError('invalid');
    const now = Date.now();
    const page: LibraryPage = {
      id: current?.id ?? randomUUID(), parentId: current?.parentId ?? input.parentId,
      createdAt: current?.createdAt ?? now, updatedAt: now, authorId: proposal?.agentId ?? grant?.id ?? owner,
      ...(grant && { agentName: grant.name }), ...(proposal && { agentName: proposal.agentName }),
      version: input.baseVersion + 1, title: input.title ?? current?.title ?? template!.name, markdown,
      ...metadataSnapshot({
        tags: input.tags ?? current?.tags ?? [],
        properties: input.properties ?? current?.properties ?? defaults.map(name => ({ name, state: 'unset' })),
        ...(current?.template && { template: current.template }),
        ...(input.template && { template: input.template }),
      }),
    };
    this.store.append(library, page, request, fingerprint, owner, proposal?.agentId ?? grant?.id ?? null);
    this.store.templates.metadata(library, page.id, page.version, page);
    this.store.references.index(library, page.id, page.version);
    this.attachments.bind(actor, library, 'document', page.id, page.version, current?.version ?? null, input.uploadIds ?? []);
    // Carry the whole immutable set forward, including citations hidden from this editor.
    const citations = current ? this.store.sources.citations(library, page.id, current.version) : [];
    if (input.citation) citations.push(input.citation);
    if (citations.length > sourceLimits.citations) throw new PageError('too_large');
    this.store.sources.cite(library, page.id, page.version, citations);
    return this.read(actor, page.id);
  }
}
