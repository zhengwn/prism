import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  titleLimit, type Proposal, type RevisionSummary, type ChangeKind, type ChangeList, type Confirmation,
  type ProposalList, type ProposalView, type LibraryPage,
} from '@prism/contracts';
import { AgentError, type AgentSession } from './agents.js';
import type { DocumentStore } from './documents.js';
import { identifier, PageError } from './page-input.js';
import { editParagraph, paragraphInput, validMarkdown } from './paragraphs.js';
import { metadataSnapshot } from './templates.js';
import { Visibility } from './tree.js';

export interface ReviewStore {
  save(library: string, item: Proposal): void;
  get(library: string, id: string): Proposal | undefined;
  list(library: string, status: Proposal['status'], after: string | null, limit: number): Proposal[];
  decide(library: string, id: string, status: 'accepted' | 'rejected', decidedAt: number, result?: {documentId: string; version: number}): void;
  active(library: string, agent: string): boolean;
  confirm(library: string, id: string, version: number, at: number): number;
  changes(library: string, rootId: string | null, authorId: string | null, latest: boolean, after: string | null, limit: number):
    (RevisionSummary & { documentId: string; currentVersion: number; cursor: string; suggested?: true })[];
  authors(library: string): { id: string; name: string }[];
}

type Actor = string | AgentSession;

function object(value: unknown, allowed: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) throw new PageError('invalid');
  return value as Record<string, unknown>;
}
function version(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new PageError('invalid');
  return value;
}
function size(value: unknown = '20') {
  if (typeof value !== 'string' || !/^([1-9]\d?|100)$/.test(value)) throw new PageError('invalid');
  return Number(value);
}
function changeCursor(value: unknown) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(value)) throw new PageError('invalid');
  try {
    const fields: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (Array.isArray(fields) && fields.length === 3 && Number.isSafeInteger(fields[0])
        && identifier(fields[1]) && version(fields[2]) && Buffer.from(JSON.stringify(fields)).toString('base64url') === value) return value;
  } catch { /* Report all malformed cursors as invalid. */ }
  throw new PageError('invalid');
}

export class Reviews {
  constructor(private readonly store: DocumentStore,
    private readonly accept: (owner: string, proposal: Proposal) => LibraryPage) {}

  private library(owner: Actor) {
    if (typeof owner !== 'string') throw new AgentError('forbidden');
    const library = this.store.library(owner);
    if (!library) throw new PageError('missing');
    return library;
  }

  private once<T>(library: string, key: string, parts: unknown[], operation: () => T): T {
    const fingerprint = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const previous = this.store.tree.replay(library, key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new PageError('request_reused');
      return JSON.parse(previous.result) as T;
    }
    if (this.store.replay(library, key)) throw new PageError('request_reused');
    const result = operation();
    this.store.tree.record(library, key, fingerprint, JSON.stringify(result));
    return result;
  }

  private visibility(library: string, agent: string) {
    return Visibility.forAgent(this.store, library, agent, 'read');
  }

  private view(library: string, item: Proposal): ProposalView {
    const current = this.store.read(library, item.documentId);
    const visible = this.visibility(library, item.agentId);
    const canAccept = item.status === 'pending' && current?.version === item.baseVersion
      && this.store.reviews.active(library, item.agentId) && !!visible.parent(item.documentId)
      && (item.kind === 'child' || visible.text(item.before) === item.before);
    return { ...item, canAccept, currentVersion: current?.version ?? null,
      target: current ? { id: current.id, title: current.title } : null };
  }

  submit(actor: AgentSession, body: unknown) {
    return this.store.transaction(() => {
      const grant = actor.authorize();
      if (!grant.suggestOnly || grant.access !== 'read') throw new AgentError('forbidden');
      const library = this.library(grant.owner);
      const keys = ['requestId', 'documentId', 'baseVersion', 'kind', 'markdown'];
      const data = object(body, [...keys, 'anchorId', 'title']);
      const { kind, title } = data;
      if (kind !== 'child' && kind !== 'paragraph') throw new PageError('invalid');
      object(body, [...keys, kind === 'child' ? 'title' : 'anchorId']);
      const documentId = identifier(data.documentId);
      const request = 'agent:' + grant.id + ':' + identifier(data.requestId);
      const baseVersion = version(data.baseVersion);
      const markdown = validMarkdown(data.markdown);
      if (!markdown.trim()) throw new PageError('invalid');
      const visible = this.visibility(library, grant.id);
      visible.access(documentId);
      const current = this.store.read(library, documentId);
      if (!current) throw new PageError('missing');
      return this.once(library, request, ['suggest-document', documentId, baseVersion, kind, data.anchorId, title, markdown], () => {
        if (current.version !== baseVersion) throw new PageError('conflict', current);
        const item = { id: randomUUID(), documentId, baseVersion, agentId: grant.id, agentName: grant.name,
          createdAt: Date.now(), markdown, status: 'pending' as const };
        if (kind === 'child') {
          if (typeof title !== 'string' || !title.trim() || title.length > titleLimit || /[\p{Cc}\p{Cs}]/u.test(title)) {
            throw new PageError('invalid');
          }
          this.store.reviews.save(library, { ...item, kind, title: title.trim() });
        } else {
          const replacement = paragraphInput({ anchorId: data.anchorId, markdown });
          const { before } = editParagraph(this.store, library, current, replacement, visible);
          this.store.reviews.save(library, { ...item, kind, anchorId: replacement.anchorId, before });
        }
        return { state: 'pending' as const, submissionId: item.id };
      });
    });
  }

  list(actor: Actor, query: Record<string, unknown> = {}): ProposalList {
    const library = this.library(actor);
    const { status = 'pending', after, limit } = object(query, ['status', 'after', 'limit']);
    if (status !== 'pending' && status !== 'accepted' && status !== 'rejected') throw new PageError('invalid');
    const count = size(limit);
    const items = this.store.reviews.list(library, status, after === undefined ? null : identifier(after), count + 1);
    const more = items.length > count;
    if (more) items.pop();
    return { items: items.map(item => this.view(library, item)), next: more ? items.at(-1)!.id : null };
  }

  decide(owner: Actor, id: string, body: unknown) {
    if (typeof owner !== 'string') throw new AgentError('forbidden');
    const library = this.library(owner);
    const { decision, requestId, baseVersion } = object(body, ['decision', 'requestId', 'baseVersion']);
    if (decision !== 'accept' && decision !== 'reject') throw new PageError('invalid');
    const store = this.store.reviews;
    return this.store.transaction(() => {
      const entry = store.get(library, identifier(id));
      if (!entry) throw new PageError('missing');
      this.once(library, identifier(requestId), ['review', id, decision, version(baseVersion)], () => {
        if (baseVersion !== entry.baseVersion || entry.status !== 'pending') throw new PageError('conflict');
        if (decision === 'accept') {
          if (!this.view(library, entry).canAccept) throw new PageError('conflict');
          const page = this.accept(owner, entry);
          store.decide(library, id, 'accepted', Date.now(), { documentId: page.id, version: page.version });
        } else store.decide(library, id, 'rejected', Date.now());
        return { id };
      });
      return this.view(library, store.get(library, id)!);
    });
  }

  confirm(owner: Actor, id: string, body: unknown): Confirmation {
    const library = this.library(owner);
    const { requestId, baseVersion } = object(body, ['requestId', 'baseVersion']);
    return this.store.transaction(() => {
      const current = this.store.read(library, identifier(id));
      if (!current) throw new PageError('missing');
      return this.once(library, identifier(requestId), ['confirm-revision', id, version(baseVersion)], () => {
        if (current.version !== baseVersion) throw new PageError('conflict');
        return { id, version: baseVersion, confirmedAt: this.store.reviews.confirm(library, id, baseVersion, Date.now()) };
      });
    });
  }

  private changesFor(library: string, entry: RevisionSummary & { documentId: string; suggested?: true }) {
    const changes: ChangeKind[] = [];
    const { documentId: id, version } = entry;
    if (entry.suggested) changes.push('suggestion');
    if (entry.restoredFrom) changes.push('restore');
    if (version === 1) changes.push('created');
    else {
      const before = this.store.read(library, id, version - 1)!;
      const after = this.store.read(library, id, version)!;
      if (before.title !== after.title) changes.push('title');
      if (before.markdown !== after.markdown) changes.push('body');
      if (!isDeepStrictEqual(metadataSnapshot(before), metadataSnapshot(after))) changes.push('metadata');
      const files = (v: number) => this.store.attachments.list(library, 'document', id, v);
      const citations = (v: number) => this.store.sources.citations(library, id, v);
      if (!isDeepStrictEqual(files(version - 1), files(version))) changes.push('attachments');
      if (!isDeepStrictEqual(citations(version - 1), citations(version))) changes.push('citations');
    }
    return changes;
  }

  changes(actor: Actor, query: Record<string, unknown> = {}): ChangeList {
    const library = this.library(actor);
    const { rootId, authorId, after, latest, limit } = object(query, ['rootId', 'authorId', 'latest', 'after', 'limit']);
    if (latest !== undefined && latest !== '1') throw new PageError('invalid');
    const count = size(limit);
    const root = rootId === undefined ? null : identifier(rootId);
    const author = authorId === undefined ? null : authorId === 'owner' ? String(actor) : identifier(authorId);
    const nodes = new Map(this.store.tree.snapshot(library).nodes.map(item => [item.id, item]));
    if (root && !nodes.has(root)) throw new PageError('missing');
    const rows = this.store.reviews.changes(library, root, author, latest === '1', changeCursor(after), count + 1);
    // A continuation is issued only if at least one further matching revision existed.
    if (after !== undefined && !rows.length) throw new PageError('cursor_changed');
    const more = rows.length > count;
    if (more) rows.pop();
    const items = rows.map(row => {
      const path = [];
      let id = nodes.get(row.documentId)?.parentId;
      while (id) {
        const item = nodes.get(id);
        if (!item || path.length > nodes.size) throw new PageError('missing');
        path.push({ id, title: item.title });
        id = item.parentId;
      }
      const { documentId, title, version, updatedAt, authorId, agentName, restoredFrom, restoreReason, confirmedAt } = row;
      return { documentId, title, version, updatedAt, authorId, path: path.reverse(), changes: this.changesFor(library, row),
        currentVersion: row.currentVersion, ...(agentName && { agentName }), ...(confirmedAt && { confirmedAt }),
        ...(restoredFrom && { restoredFrom }), ...(restoreReason && { restoreReason }) };
    });
    return { items, next: more ? rows.at(-1)!.cursor : null, authors: this.store.reviews.authors(library) };
  }
}
