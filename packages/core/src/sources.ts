import { createHash, randomUUID } from 'node:crypto';
import {
  agentAccess, sourceLimits, type AgentAccess, type Citation, type DocumentSources, type EffectiveAccess, type SourceContent,
  type SourceList, type SourcePermissions, type SourceReceipt, type SourceSnapshot, type SourceSummary, type SourceView,
} from '@prism/contracts';
import { AgentError, cappedAccess, type AgentSession } from './agents.js';
import { uploadIds, type Attachments } from './attachments.js';
import type { DocumentStore } from './documents.js';
import { identifier, PageError } from './page-input.js';
import { originalText } from './projected-input.js';
import { Visibility, type DocumentTree } from './tree.js';

export interface SourceStore {
  head(library: string, id: string): { title: string; version: number };
  get(library: string, id: string, version?: number): SourceSnapshot | undefined;
  list(library: string, agent: string | null, query: string, after: string | null, limit: number,
    mask?: (value: string) => string): SourceSummary[];
  duplicate(library: string, agent: string | null, identity: string | readonly string[]): string | undefined;
  append(library: string, page: SourceSnapshot, identity: string, owner: string, agent: string | null): void;
  access(library: string, id: string, agent: string): EffectiveAccess;
  grants(library: string, id: string): { agentId: string; access: AgentAccess }[];
  grantsFor(library: string, agent: string): { id: string; title: string; access: AgentAccess }[];
  grant(library: string, id: string, agent: string, access: EffectiveAccess): void;
  version(library: string): number;
  documentIds(library: string, id: string): string[];
  sourceIds(library: string, document: string): string[];
  linkedSummaries(library: string, document: string, agent: string | null): SourceSummary[];
  associate(library: string, id: string, document: string, linked: boolean): void;
  citations(library: string, document: string, version: number): Citation[];
  cite(library: string, document: string, version: number, items: Citation[]): void;
}
type Actor = string | AgentSession;
type AssociationReceipt = Pick<DocumentSources, 'baseVersion' | 'sourceVersion'>;
type StoredReceipt = SourceReceipt & { association?: AssociationReceipt };
type Scope = { owner: string; library: string; agent: string | null; cap: AgentAccess; visible?: Visibility };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function fields(value: unknown, names: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(k => !names.includes(k))) throw new PageError('invalid');
  return value as Record<string, unknown>;
}

function positive(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new PageError('invalid');
  return value;
}

function line(value: unknown, limit: number, required = false) {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > limit
      || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) throw new PageError('invalid');
  return value.trim();
}

export function citationInput(value: unknown): Citation {
  const data = fields(value, ['sourceId', 'snapshot', 'quote', 'locator']);
  const { quote } = data;
  if (quote !== undefined && (typeof quote !== 'string' || !quote.trim() || quote.length > sourceLimits.quote
      || /\p{Cs}/u.test(quote) || quote.includes('\0'))) throw new PageError('invalid');
  return { sourceId: identifier(data.sourceId), snapshot: positive(data.snapshot),
    locator: line(data.locator, sourceLimits.locator, true), ...(quote && { quote }) };
}

function content(data: Record<string, unknown>): SourceContent {
  const { text = '' } = data;
  if (typeof text !== 'string' || Buffer.byteLength(text) > sourceLimits.textBytes
      || /\p{Cs}/u.test(text) || text.includes('\0')) throw new PageError('invalid');
  const url = line(data.url, sourceLimits.url);
  if (url) {
    const address = URL.parse(url);
    if (!address || !['https:', 'http:'].includes(address.protocol) || address.username || address.password
        || !/^https?:\/\//i.test(url)) throw new PageError('invalid');
  }
  return { title: line(data.title, sourceLimits.title, true), author: line(data.author, sourceLimits.author),
    published: line(data.published, sourceLimits.published), url, text };
}

function summary<T extends SourceSummary>(page: T, visible?: Visibility) {
  if (!visible) return page;
  return { ...page, title: visible.text(page.title), author: visible.text(page.author),
    published: visible.text(page.published), url: visible.text(page.url),
    ...(page.agentName && { agentName: visible.text(page.agentName) }) };
}

export class Sources {
  constructor(private readonly store: DocumentStore, private readonly tree: DocumentTree, private readonly files: Attachments) {}

  private scope(actor: Actor): Scope {
    const grant = typeof actor === 'string' ? { owner: actor } : actor.authorize();
    const { owner } = grant;
    const library = this.store.library(owner);
    if (!library) throw new PageError('missing');
    if (!('id' in grant)) return { owner, library, agent: null, cap: 'write' };
    return { owner, library, agent: grant.id, cap: grant.access,
      visible: Visibility.forAgent(this.store, library, grant.id, grant.access) };
  }

  private access({ library, agent, cap }: Scope, id: string) {
    const level = agent ? this.store.sources.access(library, id, agent) : 'write';
    if (level === 'none') return level;
    return cappedAccess(level, cap);
  }

  private snapshot(scope: Scope, id: string, version?: number) {
    if (this.access(scope, identifier(id)) === 'none') throw new PageError('missing');
    const page = this.store.sources.get(scope.library, id, version);
    if (!page) throw new PageError('missing');
    return page;
  }

  private document(scope: Scope, id: string, action?: 'create' | 'write') {
    identifier(id);
    const level = scope.visible?.access(id) ?? 'write';
    if (action && (level === 'read' || (action === 'write' && level !== 'write'))) throw new AgentError('forbidden');
    const [document] = this.store.summaries(scope.library, [id]);
    if (!document) throw new PageError('missing');
    return document;
  }

  list(actor: Actor, input: Record<string, unknown> = {}): SourceList {
    const { query, after, limit = '30' } = fields(input, ['query', 'after', 'limit']);
    if (typeof limit !== 'string' || !/^([1-9]\d?|100)$/.test(limit)) throw new PageError('invalid');
    const scope = this.scope(actor);
    const cursor = after === undefined ? null : identifier(after);
    if (cursor) this.snapshot(scope, cursor);
    const items = this.store.sources.list(scope.library, scope.agent, line(query, 200), cursor, Number(limit) + 1,
      scope.visible?.text.bind(scope.visible));
    const more = items.length > Number(limit);
    if (more) items.pop();
    return { items, next: more ? items.at(-1)!.id : null };
  }

  read(actor: Actor, id: string, version?: number): SourceView {
    const scope = this.scope(actor);
    const { visible, library } = scope;
    const current = this.snapshot(scope, id);
    const page = version === undefined ? current : this.snapshot(scope, id, positive(version));
    const ids = this.store.sources.documentIds(library, id).filter(doc => !visible || visible.parent(doc));
    return {
      ...summary(page, visible), text: visible?.text(page.text) ?? page.text, currentVersion: current.version,
      attachments: this.store.attachments.list(library, 'source', id, page.version)
        .map(file => ({ ...file, name: visible?.text(file.name) ?? file.name })),
      documents: this.store.summaries(library, ids).map(({ id, title }) => ({ id, title: visible?.text(title) ?? title })),
    };
  }

  private once(scope: Scope, requestId: unknown, payload: unknown[], change: () => StoredReceipt) {
    const { agent, library } = scope;
    const key = (agent ? 'agent:' + agent + ':' : '') + identifier(requestId);
    const fingerprint = digest(payload);
    const previous = this.store.tree.replay(library, key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new PageError('request_reused');
      const receipt = JSON.parse(previous.result) as StoredReceipt;
      this.snapshot(scope, receipt.id);
      return receipt;
    }
    if (this.store.replay(library, key)) throw new PageError('request_reused');
    const result = change();
    this.store.tree.record(library, key, fingerprint, JSON.stringify(result));
    return result;
  }

  write(actor: Actor, id: string | null, body: unknown): SourceReceipt {
    const data = fields(body, ['requestId', 'baseVersion', 'title', 'url', 'text', 'author', 'published', 'uploadIds',
      ...(id === null ? ['documentId', 'documentVersion'] : [])]);
    const input = content(data);
    const files = uploadIds(data.uploadIds);
    const doc = data.documentId === undefined ? null : identifier(data.documentId);
    if (id === null && data.baseVersion !== 0 || !doc && data.documentVersion !== undefined) throw new PageError('invalid');
    const base = id === null ? 0 : positive(data.baseVersion);
    const documentVersion = doc ? positive(data.documentVersion) : null;
    return this.files.transaction(() => {
      const scope = this.scope(actor);
      const { library, owner, agent } = scope;
      const origin = doc && this.document(scope, doc, 'create');
      const current = id === null ? null : this.snapshot(scope, id);
      if (agent && (current ? this.access(scope, current.id) !== 'write' : !origin)) throw new AgentError('forbidden');
      return this.once(scope, data.requestId, ['collect', id, base, doc, documentVersion, input, files], () => {
        if (origin && origin.version !== documentVersion || current && current.version !== base) throw new PageError('conflict');
        // Preserve the submitted fingerprint above. The snapshot and its duplicate
        // check must use the same full content, even when one field was masked.
        if (current && scope.visible) {
          for (const field of ['title', 'author', 'published', 'url', 'text'] as const) {
            input[field] = originalText(scope.visible, input[field], current[field]);
          }
        }
        const address = input.url && new URL(input.url);
        if (address) address.hash = '';
        const hashes = this.files.prepared(actor, files).map(item => item.sha256);
        const text = input.text.trim();
        const fileOnly = !address && !text;
        if (fileOnly) {
          if (current) hashes.push(...this.store.attachments.list(library, 'source', current.id, base).map(item => item.sha256));
          if (!hashes.length) throw new PageError('invalid');
          hashes.sort();
        }
        const identity = digest(address ? ['url', address.href] : text ? ['text', text, input.author] : ['files', hashes]);
        if (!current) {
          const duplicate = this.store.sources.duplicate(library, agent, fileOnly ? hashes : identity);
          if (duplicate) return { id: duplicate, version: this.snapshot(scope, duplicate).version, duplicate: true };
        }
        if (current && !files.length && Object.entries(input).every(([key, value]) => current[key as keyof SourceContent] === value)) {
          return { id: current.id, version: base, duplicate: true };
        }
        const source = current?.id ?? randomUUID();
        const version = base + 1;
        this.store.sources.append(library, {
          ...input, id: source, version, collectedAt: Date.now(), collectorId: agent ?? owner, hasText: !!input.text,
        }, identity, owner, agent);
        this.files.bind(actor, library, 'source', source, version, base || null, files);
        if (doc) {
          for (const rule of this.tree.permissions(owner, doc, false).items) {
            if (rule.effective !== 'none') this.store.sources.grant(library, source, rule.agentId, rule.effective);
          }
          this.store.sources.associate(library, source, doc, true);
        }
        return { id: source, version, duplicate: false };
      });
    });
  }

  permissions(actor: Actor, id: string): SourcePermissions {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    const scope = this.scope(actor);
    const current = this.snapshot(scope, id);
    const { library } = scope;
    return { baseVersion: current.version, sourceVersion: this.store.sources.version(library),
      items: this.store.tree.snapshot(library).agents.map(({ id: agentId, access, name }) => ({
        agentId, name, access, effective: this.access({ ...scope, agent: agentId, cap: access }, id),
      })) };
  }

  grant(actor: Actor, id: string, body: unknown) {
    const data = fields(body, ['requestId', 'baseVersion', 'sourceVersion', 'agentId', 'access']);
    const agent = identifier(data.agentId);
    const access = data.access === 'none' ? 'none' : agentAccess.find(level => level === data.access);
    if (!access) throw new PageError('invalid');
    return this.store.transaction(() => {
      const current = this.permissions(actor, id);
      const scope = this.scope(actor);
      this.once(scope, data.requestId, ['grant-source', id, agent, access, positive(data.baseVersion), positive(data.sourceVersion)], () => {
        if (current.baseVersion !== data.baseVersion || current.sourceVersion !== data.sourceVersion) throw new PageError('stale_preview');
        const connection = current.items.find(item => item.agentId === agent);
        if (!connection) throw new PageError('missing');
        if (access !== 'none' && agentAccess.indexOf(connection.access) < agentAccess.indexOf(access)) throw new PageError('invalid');
        this.store.sources.grant(scope.library, id, agent, access);
        return { id, version: current.baseVersion, duplicate: false };
      });
      return this.permissions(actor, id);
    });
  }

  linked(actor: Actor, document: string): DocumentSources {
    const scope = this.scope(actor);
    const { library, visible } = scope;
    const baseVersion = this.document(scope, document).version;
    const items = this.store.sources.linkedSummaries(library, document, scope.agent).map(item => {
      // Preserve the field order used by existing association receipts.
      const { id, version, title, url, published, author, collectorId, collectedAt, agentName, hasText } = item;
      return summary({ id, version, title, url, published, author, collectorId, collectedAt, hasText,
        ...(agentName && { agentName }) }, visible);
    });
    // The library-wide counter could reveal unrelated activity to a connection.
    const sourceVersion = visible ? parseInt(digest([document, items]).slice(0, 12), 16) + 1 : this.store.sources.version(library);
    return { baseVersion, sourceVersion, items };
  }

  associate(actor: Actor, document: string, body: unknown): DocumentSources;
  associate(actor: AgentSession, document: string, body: unknown, result: 'receipt'): AssociationReceipt;
  associate(actor: Actor, document: string, body: unknown, result?: 'receipt') {
    const data = fields(body, ['requestId', 'sourceId', 'baseVersion', 'sourceVersion', 'linked']);
    const { linked } = data;
    const id = identifier(data.sourceId);
    if (typeof linked !== 'boolean') throw new PageError('invalid');
    return this.store.transaction(() => {
      const scope = this.scope(actor);
      this.document(scope, document, 'write');
      const page = this.snapshot(scope, id);
      const payload = ['link-source', document, id, linked, positive(data.baseVersion), positive(data.sourceVersion)];
      let updated: DocumentSources | undefined;
      const receipt = this.once(scope, data.requestId, payload, () => {
        const current = this.linked(actor, document);
        if (current.baseVersion !== data.baseVersion || current.sourceVersion !== data.sourceVersion) throw new PageError('stale_preview');
        this.store.sources.associate(scope.library, id, document, linked);
        updated = this.linked(actor, document);
        const { baseVersion, sourceVersion } = updated;
        return { id, version: page.version, duplicate: false, ...(scope.agent && { association: { baseVersion, sourceVersion } }) };
      });
      if (result === 'receipt' && receipt.association) return receipt.association;
      // The Web response is always live. Older requests stored no association versions.
      const list = updated ?? this.linked(actor, document);
      return result === 'receipt' ? { baseVersion: list.baseVersion, sourceVersion: list.sourceVersion } : list;
    });
  }
}
