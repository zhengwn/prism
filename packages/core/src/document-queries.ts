import type { Children, HistoricalPage, PageWithAncestors, RevisionList } from '@prism/contracts';
import { accessScope, type Actor, type Scope } from './access.js';
import { AgentError, type AgentSession } from './agents.js';
import { loadPage, projectPage, type PageAccessStore } from './document-access.js';
import { fields, identifier, PageError, pageLimit, positive, positiveParam } from './page-input.js';
import type { PageStore } from './page-store.js';
import { lookup, references, type ReferenceStore } from './references.js';
import type { TreeStore } from './visibility.js';

type QueryStore = PageAccessStore & Pick<PageStore,
  'snapshot' | 'summaries' | 'ancestors' | 'history' | 'children' | 'search'> & {
  references: Omit<ReferenceStore, 'index'>;
  tree: Pick<TreeStore, 'snapshot'>;
};

export class DocumentQueries {
  constructor(private readonly store: QueryStore, private readonly readingOrigin?: () => string) {}

  read(actor: Actor, id: string, anchorId?: string, expectedRevision?: number) {
    // Resolve the grant, ancestor path, content and embedded routes against one view.
    return this.store.snapshot(() => this.readPage(accessScope(this.store, actor), id, anchorId, expectedRevision));
  }

  private readPage(scope: Scope, id: string, anchorId?: string, expectedRevision?: number) {
    const page = loadPage(this.store, scope, id);
    // A revision from search or a write receipt is a precondition. Never fetch history on its behalf.
    if (expectedRevision !== undefined) positive(expectedRevision);
    const changed = expectedRevision !== undefined && expectedRevision !== page.version;
    if (!changed && anchorId !== undefined) {
      identifier(anchorId);
      const anchor = this.store.references.anchors(scope.library, id, page.version).find(item => item.id === anchorId);
      if (!anchor) throw new PageError('anchor_missing');
      page.markdown = page.markdown.slice(anchor.start, anchor.end);
    }
    const result = projectPage(scope, page);
    if (changed) throw new PageError('conflict', result);
    return result;
  }

  readPath(actor: Actor, id: string): PageWithAncestors {
    // Only the owner can walk through every ancestor. Agent paths stop at the first hidden parent.
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    return this.store.snapshot(() => {
      const scope = accessScope(this.store, actor);
      const page = loadPage(this.store, scope, id);
      return { page, ancestors: page.parentId ? this.store.ancestors(scope.library, page.parentId) : [] };
    });
  }

  references(actor: Actor, id: string, query: Record<string, unknown> = {}) {
    fields(query, ['version']);
    return this.store.snapshot(() => {
      const scope = accessScope(this.store, actor);
      // Backlinks always require all visible IDs. Reuse that projection for outgoing links.
      scope.visibility?.complete();
      const current = loadPage(this.store, scope, id);
      const revision = query.version === undefined ? current.version : positiveParam(query.version);
      if (revision !== current.version && (scope.grant || !this.store.references.target(scope.library, id, revision))) {
        throw new PageError('missing');
      }
      const origin = this.readingOrigin?.();
      const result = references(this.store.references, scope.library, id, revision, current.version, scope.visibility, origin);
      if (!scope.grant && origin) result.readingOrigin = origin;
      return result;
    });
  }

  lookup(actor: Actor, query: Record<string, unknown>) {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    return this.store.snapshot(() => lookup(this.store.tree, accessScope(this.store, actor).library, query));
  }

  history(actor: Actor, id: string, query: Record<string, unknown>): RevisionList {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    fields(query, ['before', 'limit']);
    const before = query.before === undefined ? null : positiveParam(query.before);
    const limit = pageLimit(query.limit);
    return this.store.snapshot(() => {
      const scope = accessScope(this.store, actor);
      const items = this.store.history(scope.library, identifier(id), before, limit + 1);
      const current = before === null ? items[0] : this.store.history(scope.library, id, null, 1)[0];
      if (!current) throw new PageError('missing');
      const more = items.length > limit;
      if (more) items.pop();
      return { items, next: more ? items.at(-1)!.version : null, currentVersion: current.version };
    });
  }

  revision(actor: Actor, id: string, version: string): HistoricalPage {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    const number = positiveParam(version);
    return this.store.snapshot(() => {
      const scope = accessScope(this.store, actor);
      const current = loadPage(this.store, scope, id);
      const page = current.version === number ? current : loadPage(this.store, scope, id, number);
      const [entry] = this.store.history(scope.library, id, number + 1, 1);
      if (entry?.version !== number) throw new PageError('missing');
      return { ...page, ...entry, currentVersion: current.version,
        ...(this.readingOrigin && { readingOrigin: this.readingOrigin() }) };
    });
  }

  search(actor: AgentSession, query: string, rootId?: string, cursor?: string, limit = 10) {
    if (!query.trim() || query.length > 200 || query.includes('\0')
        || !Number.isInteger(limit) || limit < 1 || limit > 50) throw new PageError('invalid');
    return this.store.snapshot(() => {
      const scope = accessScope(this.store, actor);
      if (!scope.grant) throw new AgentError('unauthorized');
      const ids = scope.visibility.candidates(rootId === undefined ? undefined : identifier(rootId));
      if (cursor !== undefined && !ids.includes(identifier(cursor))) throw new PageError('missing');
      const items = this.store.search(scope.library, ids, query.trim(), cursor ?? null, limit + 1);
      const more = items.length > limit;
      if (more) items.pop();
      return { items, nextCursor: more ? items.at(-1)!.documentId : null };
    });
  }

  list(actor: Actor, query: Record<string, unknown>): Children {
    // A concurrent move cannot introduce a child after its parent's access was checked.
    return this.store.snapshot(() => this.listPage(actor, query));
  }

  private listPage(actor: Actor, query: Record<string, unknown>): Children {
    const { parentId, after, limit } = fields(query, ['parentId', 'after', 'limit']);
    const count = pageLimit(limit, 50);
    const scope = accessScope(this.store, actor);
    const parent = parentId === undefined ? null : identifier(parentId);
    const cursor = after === undefined ? null : identifier(after);
    const size = count + 1;
    let items: Children['items'];
    if (scope.visibility) {
      const { visibility } = scope;
      const ids = visibility.list(parent, cursor, size);
      items = this.store.summaries(scope.library, ids).map(item => ({
        ...item, title: visibility.text(item.title), parentId: parent,
        access: visibility.access(item.id), hasChildren: visibility.hasChildren(item.id),
      }));
    } else {
      if (parent) loadPage(this.store, scope, parent);
      if (cursor && loadPage(this.store, scope, cursor).parentId !== parent) throw new PageError('missing');
      items = this.store.children(scope.library, parent, cursor, size);
    }
    const more = items.length > count;
    if (more) items.pop();
    return { items, next: more ? items.at(-1)!.id : null };
  }
}
