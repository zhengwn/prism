import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { TrashEntry, TrashPreview } from '@prism/contracts';
import { AgentError, type AgentSession } from './agents.js';
import type { DocumentStore } from './documents.js';
import { identifier, PageError } from './page-input.js';
import { Visibility } from './tree.js';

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

export class Trash {
  private readonly key = randomBytes(32);
  constructor(private readonly store: DocumentStore) {}

  private library(actor: string | AgentSession) {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    const library = this.store.library(actor);
    if (!library) throw new PageError('missing');
    return library;
  }

  list(actor: string | AgentSession) {
    return { items: this.store.trash.list(this.library(actor)) };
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

  preview(actor: string | AgentSession, id: string, operation: unknown) {
    const library = this.library(actor);
    try {
      return this.store.transaction((): never => {
        throw new PreviewRollback(this.stage(library, identifier(id), action(operation)));
      });
    } catch (error) {
      if (error instanceof PreviewRollback) return error.value;
      throw error;
    }
  }

  apply(actor: string | AgentSession, id: string, body: unknown) {
    const library = this.library(actor);
    identifier(id);
    if (!body || typeof body !== 'object' || Array.isArray(body)
        || Object.keys(body).some(k => !['operation', 'requestId', 'treeVersion', 'baseVersion', 'sourceVersion', 'previewToken'].includes(k))) {
      throw new PageError('invalid');
    }
    const data = body as Record<string, unknown>;
    const request = identifier(data.requestId);
    const operation = action(data.operation);
    const { treeVersion, sourceVersion, baseVersion, previewToken } = data;
    if (![baseVersion, sourceVersion, treeVersion].every(value => Number.isSafeInteger(value) && Number(value) > 0)
        || typeof previewToken !== 'string' || !previewToken) throw new PageError('invalid');
    const fingerprint = createHash('sha256').update(JSON.stringify([
      'trash', id, operation, treeVersion, sourceVersion, baseVersion, previewToken,
    ])).digest('hex');
    return this.store.transaction(() => {
      const { tree } = this.store;
      const previous = tree.replay(library, request);
      const result = { id, operation };
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new PageError('request_reused');
        return result;
      }
      if (this.store.replay(library, request)) throw new PageError('request_reused');
      if (tree.version(library) !== treeVersion || this.store.sources.version(library) !== sourceVersion) {
        throw new PageError('stale_preview');
      }
      const fresh = this.stage(library, id, operation);
      if (fresh.previewToken !== previewToken || fresh.baseVersion !== baseVersion) throw new PageError('stale_preview');
      if (operation === 'trash') this.store.trash.move(library, id, Date.now());
      tree.record(library, request, fingerprint, JSON.stringify(result));
      return result;
    });
  }
}
