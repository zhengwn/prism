import { createHmac, randomBytes } from 'node:crypto';
import type { TrashEntry, TrashPreview } from '@prism/contracts';
import { ownerLibrary, type Actor } from './access.js';
import type { AttachmentStore } from './attachments.js';
import type { SourceStore } from './sources.js';
import { fields, identifier, PageError, positive } from './page-input.js';
import { once, type WriteStore } from './requests.js';
import { Visibility, type TreeStore } from './visibility.js';

export interface TrashStore {
  list(library: string): TrashEntry[];
  root(library: string, id: string): string | undefined;
  move(library: string, id: string, deletedAt: number): void;
  restore(library: string, id: string): void;
}

type Operation = TrashPreview['operation'];
class PreviewRollback {
  constructor(readonly value: TrashPreview) {}
}

function action(value: unknown): Operation {
  if (value !== 'trash' && value !== 'restore') throw new PageError('invalid');
  return value;
}

type TrashDependencies = WriteStore & {
  tree: Pick<TreeStore, 'version' | 'snapshot' | 'topology'>;
  trash: TrashStore;
  sources: Pick<SourceStore, 'version' | 'sourceIds' | 'citations'>;
  attachments: Pick<AttachmentStore, 'list'>;
};

export class Trash {
  private readonly key = randomBytes(32);
  constructor(private readonly store: TrashDependencies) {}

  list(actor: Actor) {
    return { items: this.store.trash.list(ownerLibrary(this.store, actor)) };
  }

  // Always under the writer lock. Project a restoration using exactly the same tree as the real write.
  private stage(library: string, id: string, operation: Operation): TrashPreview {
    const { tree, trash, sources, attachments } = this.store;
    const treeVersion = tree.version(library);
    const sourceVersion = sources.version(library);
    if (operation === 'restore') {
      const item = trash.list(library).find(entry => entry.id === id);
      if (!item) throw new PageError('missing');
      if (item.parentId && trash.root(library, item.parentId)) throw new PageError('parent_trashed');
      trash.restore(library, id);
    }
    const state = tree.snapshot(library);
    const root = state.nodes.find(node => node.id === id);
    if (!root) throw new PageError('missing');
    const children = new Map<string, typeof state.nodes>();
    for (const node of state.nodes) {
      if (node.parentId === null) continue;
      const siblings = children.get(node.parentId) ?? [];
      siblings.push(node);
      children.set(node.parentId, siblings);
    }
    const branch = [root];
    const related = new Set<string>();
    let files = 0;
    for (const node of branch) {
      if (branch.length > state.nodes.length) throw new Error('Invalid document hierarchy.');
      for (const child of children.get(node.id) ?? []) branch.push(child);
      for (const source of sources.sourceIds(library, node.id)) related.add(source);
      for (const citation of sources.citations(library, node.id, node.version)) related.add(citation.sourceId);
      files += attachments.list(library, 'document', node.id, node.version).length;
    }
    const documentIds = branch.map(node => node.id);
    const connections = state.agents.flatMap(agent => {
      const visible = new Visibility(tree.topology(library, agent.id), agent.access);
      const count = documentIds.filter(doc => visible.parent(doc)).length;
      return count ? [{ agentId: agent.id, name: agent.name, count }] : [];
    });
    const preview = { id, title: root.title, operation, documentIds, count: branch.length,
      baseVersion: root.version, treeVersion, sourceVersion, connections, sources: related.size, attachments: files };
    const previewToken = createHmac('sha256', this.key).update(JSON.stringify([library, preview, branch])).digest('hex');
    return { ...preview, previewToken };
  }

  preview(actor: Actor, id: string, operation: unknown) {
    const library = ownerLibrary(this.store, actor);
    try {
      return this.store.transaction((): never => {
        throw new PreviewRollback(this.stage(library, identifier(id), action(operation)));
      });
    } catch (error) {
      if (error instanceof PreviewRollback) return error.value;
      throw error;
    }
  }

  apply(actor: Actor, id: string, body: unknown) {
    const library = ownerLibrary(this.store, actor);
    identifier(id);
    const data = fields(body, ['operation', 'requestId', 'treeVersion', 'baseVersion', 'sourceVersion', 'previewToken']);
    const request = identifier(data.requestId);
    const operation = action(data.operation);
    const baseVersion = positive(data.baseVersion);
    const sourceVersion = positive(data.sourceVersion);
    const treeVersion = positive(data.treeVersion);
    const { previewToken } = data;
    if (typeof previewToken !== 'string' || !previewToken) throw new PageError('invalid');
    const payload = ['trash', id, operation, treeVersion, sourceVersion, baseVersion, previewToken];
    return this.store.transaction(() => once(this.store, library, request, payload, () => {
      const { tree } = this.store;
      if (tree.version(library) !== treeVersion || this.store.sources.version(library) !== sourceVersion) {
        throw new PageError('stale_preview');
      }
      const fresh = this.stage(library, id, operation);
      if (fresh.previewToken !== previewToken || fresh.baseVersion !== baseVersion) throw new PageError('stale_preview');
      if (operation === 'trash') this.store.trash.move(library, id, Date.now());
      return { id, operation };
    }));
  }
}
