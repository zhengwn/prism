import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  type Proposal, type RevisionSummary, type ChangeKind, type ChangeList, type Confirmation,
  type ProposalList, type ProposalView, type LibraryPage,
} from '@prism/contracts';
import { accessScope, ownerLibrary, type Actor } from './access.js';
import { loadPage, projectPage } from './document-access.js';
import { AgentError, type AgentSession } from './agents.js';
import type { PageStore } from './page-store.js';
import { fields, identifier, PageError, pageLimit, positive, titleInput } from './page-input.js';
import { once, requestKey, type WriteStore } from './requests.js';
import { editParagraph, paragraphInput, validMarkdown } from './paragraphs.js';
import { metadataSnapshot } from './templates.js';
import { Visibility, type VisibilityStore } from './visibility.js';
import type { AttachmentStore } from './attachments.js';
import type { ReferenceStore } from './references.js';
import type { SourceStore } from './sources.js';

export interface ReviewStore {
  save(library: string, item: Proposal): void;
  get(library: string, id: string): Proposal | undefined;
  list(library: string, status: Proposal['status'], after: string | null, limit: number): Proposal[];
  decide(library: string, id: string, status: 'accepted' | 'rejected', decidedAt: number, result?: {documentId: string; version: number}): void;
  active(library: string, agent: string): boolean;
  confirm(library: string, id: string, version: number, at: number): number;
  changes(library: string, rootId: string | null, authorId: string | null, latest: boolean, after: string | null, limit: number):
    (RevisionSummary & { documentId: string; parentId: string | null; currentVersion: number; cursor: string; suggested?: true })[];
  authors(library: string): { id: string; name: string }[];
}


function changeCursor(value: unknown) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(value)) throw new PageError('invalid');
  try {
    const parts: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (Array.isArray(parts) && parts.length === 3 && Number.isSafeInteger(parts[0])
        && identifier(parts[1]) && positive(parts[2]) && Buffer.from(JSON.stringify(parts)).toString('base64url') === value) return value;
  } catch { /* Report all malformed cursors as invalid. */ }
  throw new PageError('invalid');
}

type ReviewDependencies = WriteStore & VisibilityStore & Pick<PageStore, 'snapshot' | 'read' | 'ancestors' | 'summaries'> & {
  reviews: ReviewStore;
  references: Pick<ReferenceStore, 'anchors'>;
  attachments: Pick<AttachmentStore, 'list'>;
  sources: Pick<SourceStore, 'citations'>;
};

export class Reviews {
  constructor(private readonly store: ReviewDependencies,
    private readonly accept: (owner: string, proposal: Proposal) => LibraryPage) {}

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
      const scope = accessScope(this.store, actor);
      const { grant, library, visibility: visible } = scope;
      if (!grant?.suggestOnly || grant.access !== 'read') throw new AgentError('forbidden');
      const keys = ['requestId', 'documentId', 'baseVersion', 'kind', 'markdown'];
      const data = fields(body, [...keys, 'anchorId', 'title']);
      const { kind, title } = data;
      if (kind !== 'child' && kind !== 'paragraph') throw new PageError('invalid');
      fields(body, [...keys, kind === 'child' ? 'title' : 'anchorId']);
      const documentId = identifier(data.documentId);
      const request = requestKey(identifier(data.requestId), grant.id);
      const baseVersion = positive(data.baseVersion);
      const markdown = validMarkdown(data.markdown);
      if (!markdown.trim()) throw new PageError('invalid');
      const current = loadPage(this.store, scope, documentId);
      return once(this.store, library, request, ['suggest-document', documentId, baseVersion, kind, data.anchorId, title, markdown], () => {
        if (current.version !== baseVersion) throw new PageError('conflict', projectPage(scope, current));
        const item = { id: randomUUID(), documentId, baseVersion, agentId: grant.id, agentName: grant.name,
          createdAt: Date.now(), markdown, status: 'pending' as const };
        if (kind === 'child') {
          this.store.reviews.save(library, { ...item, kind, title: titleInput(title) });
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
    return this.store.snapshot(() => {
      const library = ownerLibrary(this.store, actor);
      const { status = 'pending', after, limit } = fields(query, ['status', 'after', 'limit']);
      if (status !== 'pending' && status !== 'accepted' && status !== 'rejected') throw new PageError('invalid');
      const count = pageLimit(limit, 20);
      const items = this.store.reviews.list(library, status, after === undefined ? null : identifier(after), count + 1);
      const more = items.length > count;
      if (more) items.pop();
      return { items: items.map(item => this.view(library, item)), next: more ? items.at(-1)!.id : null };
    });
  }

  decide(owner: Actor, id: string, body: unknown) {
    if (typeof owner !== 'string') throw new AgentError('forbidden');
    const library = ownerLibrary(this.store, owner);
    const { decision, requestId, baseVersion } = fields(body, ['decision', 'requestId', 'baseVersion']);
    if (decision !== 'accept' && decision !== 'reject') throw new PageError('invalid');
    const store = this.store.reviews;
    return this.store.transaction(() => {
      const entry = store.get(library, identifier(id));
      if (!entry) throw new PageError('missing');
      once(this.store, library, identifier(requestId), ['review', id, decision, positive(baseVersion)], () => {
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
    const library = ownerLibrary(this.store, owner);
    const { requestId, baseVersion } = fields(body, ['requestId', 'baseVersion']);
    return this.store.transaction(() => {
      const current = this.store.read(library, identifier(id));
      if (!current) throw new PageError('missing');
      return once(this.store, library, identifier(requestId), ['confirm-revision', id, positive(baseVersion)], () => {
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
    return this.store.snapshot(() => this.changePage(actor, query));
  }

  private changePage(actor: Actor, query: Record<string, unknown>): ChangeList {
    const library = ownerLibrary(this.store, actor);
    const { rootId, authorId, after, latest, limit } = fields(query, ['rootId', 'authorId', 'latest', 'after', 'limit']);
    if (latest !== undefined && latest !== '1') throw new PageError('invalid');
    const count = pageLimit(limit, 20);
    const root = rootId === undefined ? null : identifier(rootId);
    const author = authorId === undefined ? null : authorId === 'owner' ? String(actor) : identifier(authorId);
    if (root && !this.store.summaries(library, [root]).length) throw new PageError('missing');
    const rows = this.store.reviews.changes(library, root, author, latest === '1', changeCursor(after), count + 1);
    // A continuation is issued only if at least one further matching revision existed.
    if (after !== undefined && !rows.length) throw new PageError('cursor_changed');
    const more = rows.length > count;
    if (more) rows.pop();
    const paths = new Map<string, ChangeList['items'][number]['path']>();
    const items = rows.map(row => {
      if (row.parentId && !paths.has(row.parentId)) paths.set(row.parentId, this.store.ancestors(library, row.parentId));
      const { documentId, title, version, updatedAt, authorId, agentName, restoredFrom, restoreReason, confirmedAt } = row;
      const path = row.parentId ? paths.get(row.parentId)! : [];
      return { documentId, title, version, updatedAt, authorId, path, changes: this.changesFor(library, row),
        currentVersion: row.currentVersion, ...(agentName && { agentName }), ...(confirmedAt && { confirmedAt }),
        ...(restoredFrom && { restoredFrom }), ...(restoreReason && { restoreReason }) };
    });
    return { items, next: more ? rows.at(-1)!.cursor : null, authors: this.store.reviews.authors(library) };
  }
}
