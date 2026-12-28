import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { markdownBytes, sourceLimits, type Citation, type LibraryPage, type Proposal } from '@prism/contracts';
import { accessScope, type Actor, type Scope } from './access.js';
import { AgentError } from './agents.js';
import type { Attachments } from './attachments.js';
import { loadPage, loadRevision, projectPage, type PageAccessStore } from './document-access.js';
import { pageInput, restoreInput } from './document-input.js';
import type { DocumentQueries } from './document-queries.js';
import { PageError } from './page-input.js';
import type { PageStore } from './page-store.js';
import { editParagraph } from './paragraphs.js';
import { originalNames, originalProperties, originalText } from './projected-input.js';
import type { ReferenceStore } from './references.js';
import { requestFingerprint, requestKey } from './requests.js';
import type { Sources, SourceStore } from './sources.js';
import { metadataSnapshot, type TemplateStore } from './templates.js';
import type { TreeStore } from './visibility.js';

type CommandStore = PageAccessStore & Pick<PageStore,
  'transaction' | 'append' | 'recordRestore' | 'replay' | 'summaries'> & {
  tree: Pick<TreeStore, 'replay'>;
  templates: Pick<TemplateStore, 'get' | 'metadata'>;
  references: Pick<ReferenceStore, 'anchors' | 'index'>;
  sources: Pick<SourceStore, 'cite'>;
};

type RevisionInput = ReturnType<typeof pageInput>;
type SavedEvidence = { citations: Citation[] } & (
  | { restore: true; sourceVersion: number; reason: string }
  | { restore: false; input: RevisionInput; dropped: string | undefined }
);

function editCitations(revision: ReturnType<typeof loadRevision> | null, input: RevisionInput) {
  const citations = revision?.citations.slice() ?? [];
  let dropped: string | undefined;
  if (input.removeCitation) {
    const { index, expected, view } = input.removeCitation;
    // Check the projected selection and the unmasked item. An access change
    // can shift two identical citations even if the document did not change.
    const offset = revision?.visibleIndices[index];
    if (offset === undefined || !revision || revision.page.citationView !== view
        || !isDeepStrictEqual(revision.page.citations?.[index], expected)
        || !isDeepStrictEqual(citations[offset], expected)) throw new PageError('stale_preview');
    citations.splice(offset, 1, ...(input.citation ? [input.citation] : []));
    if (!citations.some(entry => entry.sourceId === expected.sourceId)) dropped = expected.sourceId;
  } else if (input.citation) citations.push(input.citation);
  if (citations.length > sourceLimits.citations) throw new PageError('too_large');
  return { citations, dropped };
}

export class DocumentCommands {
  constructor(private readonly store: CommandStore,
      private readonly attachments: Pick<Attachments, 'bind' | 'transaction'>,
      private readonly sources: Pick<Sources, 'verifyCitation'>,
      private readonly queries: Pick<DocumentQueries, 'read'>) {}

  // Only Reviews receives this callback, inside its existing approval transaction.
  accept(owner: string, proposal: Proposal) {
    const creating = proposal.kind === 'child';
    const requestId = proposal.id;
    const raw = creating
      ? { requestId, title: proposal.title, markdown: proposal.markdown, baseVersion: 0, parentId: proposal.documentId }
      : { requestId, replace: { anchorId: proposal.anchorId, markdown: proposal.markdown }, baseVersion: proposal.baseVersion };
    return this.commit(owner, creating ? null : proposal.documentId, pageInput(raw, creating, true), proposal);
  }

  restore(actor: Actor, id: string, body: unknown): LibraryPage {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    const { request, baseVersion, sourceVersion, reason } = restoreInput(body);
    const fingerprint = requestFingerprint(['restore', id, baseVersion, sourceVersion, reason]);
    return this.store.transaction(() => {
      const scope = accessScope(this.store, actor);
      const current = loadPage(this.store, scope, id);
      const saved = this.replay(scope, request, fingerprint);
      if (saved) return saved;
      if (current.version !== baseVersion) throw new PageError('conflict', current);
      const original = loadPage(this.store, scope, id, sourceVersion);
      const page: LibraryPage = {
        id, parentId: current.parentId, createdAt: current.createdAt, updatedAt: Date.now(),
        authorId: actor, version: baseVersion + 1, title: original.title, markdown: original.markdown, ...metadataSnapshot(original),
      };
      this.persist(actor, scope, page, request, fingerprint, null, {
        restore: true, sourceVersion, reason, citations: original.citations ?? [],
      });
      return loadPage(this.store, scope, id);
    });
  }

  // The caller owns the transaction. Store the revision, metadata, indexes,
  // file bindings, citations and request receipt in the same order for all writes.
  private persist(actor: Actor, scope: Scope, page: LibraryPage, request: string, fingerprint: string,
      agentId: string | null, evidence: SavedEvidence) {
    const { id, version } = page;
    const { library, owner } = scope;
    this.store.append(library, page, request, fingerprint, owner, agentId);
    this.store.templates.metadata(library, id, version, page);
    this.store.references.index(library, id, version, evidence.restore ? evidence.sourceVersion : undefined);
    if (evidence.restore) {
      this.store.recordRestore(library, id, version, evidence.sourceVersion, evidence.reason);
      this.attachments.bind(actor, library, 'document', id, version, evidence.sourceVersion, []);
    } else {
      const { uploadIds, removeAttachmentIds, baseVersion } = evidence.input;
      this.attachments.bind(actor, library, 'document', id, version, baseVersion || null, uploadIds ?? [], removeAttachmentIds);
    }
    this.store.sources.cite(library, id, version, evidence.citations, evidence.restore ? undefined : evidence.dropped);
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
        ? loadPage(this.store, scope, previous.id) : undefined;
      throw new PageError('request_reused', existing);
    }
    const page = loadPage(this.store, scope, previous.id, previous.version);
    if (scope.grant && page.attachments) {
      // Replaying an old receipt cannot re-expose files removed from the live document.
      const [head] = this.store.summaries(scope.library, [page.id]);
      if (!head) throw new PageError('missing');
      if (head.version !== page.version) {
        const live = this.store.attachments.list(scope.library, 'document', page.id, head.version);
        page.attachments = page.attachments.filter(file => live.some(item => item.id === file.id));
        if (!page.attachments.length) delete page.attachments;
      }
    }
    return projectPage(scope, page);
  }

  write(actor: Actor, id: string | null, body: unknown): LibraryPage {
    const input = pageInput(body, id === null, typeof actor !== 'string');
    return this.attachments.transaction(() => this.commit(actor, id, input));
  }

  private commit(actor: Actor, id: string | null, input: RevisionInput, proposal?: Proposal) {
    const fingerprint = requestFingerprint([id, input]);
    // Resolve the live grant inside the write lock, even for an idempotent retry.
    const scope = accessScope(this.store, actor);
    const { library, grant, owner } = scope;
    const revision = id === null ? null : loadRevision(this.store, scope, id);
    const current = revision?.page;
    if (input.parentId) loadPage(this.store, scope, input.parentId);
    if (grant) {
      const allowed = current
        ? scope.visibility.access(current.id) === 'write' && input.markdown === undefined
        : input.parentId !== null && scope.visibility.access(input.parentId) !== 'read';
      if (!allowed) throw new AgentError('forbidden');
    }

    const request = proposal ? 'accepted:' + proposal.id : requestKey(input.requestId, grant?.id);
    if (input.removeCitation && grant && !scope.visibility.canReadSource(input.removeCitation.expected.sourceId)) {
      throw new PageError('missing');
    }
    if (input.citation) this.sources.verifyCitation(actor, input.citation);
    const previous = this.replay(scope, request, fingerprint, id === null);
    if (previous) return previous;
    if (current && current.version !== input.baseVersion) throw new PageError('conflict', projectPage(scope, current));
    const { citations, dropped } = editCitations(revision, input);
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
    this.persist(actor, scope, page, request, fingerprint, proposal?.agentId ?? grant?.id ?? null, {
      restore: false, input, citations, dropped,
    });
    return this.queries.read(actor, page.id);
  }
}
