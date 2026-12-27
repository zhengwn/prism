import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  pageSettings, filterDocumentTargets, type AgentAccess, type AgentScope, type DocumentRef, type EffectiveAccess, type MovePreview, type PagePermissions,
  type PageSetting, type TreeResult,
} from '@prism/contracts';
import { AgentError, cappedAccess, type AgentSession } from './agents.js';
import type { DocumentStore } from './documents.js';
import { identifier, PageError } from './page-input.js';

type Node = { id: string; parentId: string | null };
type NamedNode = Node & { title: string; version: number };
type Rule = Exclude<PageSetting, 'inherit'>;
type Assignment = { documentId: string; agentId: string; setting: Rule };
type Snapshot = {
  treeVersion: number;
  nodes: NamedNode[];
  agents: { id: string; name: string; access: AgentAccess; suggestOnly?: true }[];
  rules: Assignment[];
};
export interface TreeStore {
  topology(library: string, agentId: string): (Node & { setting: Rule | null })[];
  snapshot(library: string): Snapshot;
  version(library: string): number;
  setPermission(library: string, id: string, agentId: string, setting: PageSetting): void;
  move(library: string, id: string, parentId: string | null): void;
  replay(library: string, request: string): { fingerprint: string; result: string } | undefined;
  record(library: string, request: string, fingerprint: string, result: string): void;
}

type Permission = { source: string | null; access: EffectiveAccess };
const privatePage: Permission = { source: null, access: 'none' };
const rank = { none: 0, read: 1, create: 2, write: 3 };

function resolve(inherited: Permission, cap: AgentAccess, id: string, rule?: Rule | null): Permission {
  if (!rule) return inherited;
  return { source: id, access: rule === 'write' ? cap : rule };
}

function addChild(children: Map<string | null, string[]>, parent: string | null, id: string) {
  const siblings = children.get(parent);
  if (siblings) siblings.push(id);
  else children.set(parent, [id]);
}

class Hierarchy<T extends Node> {
  readonly nodes = new Map<string, T>();
  readonly children = new Map<string | null, string[]>();

  constructor(rows: T[]) {
    for (const node of rows) {
      this.nodes.set(node.id, node);
      addChild(this.children, node.parentId, node.id);
    }
  }

  // Parent-first even after moving an older document under a newer one.
  branch(root: string | null) {
    const order = root === null ? [...this.children.get(null) ?? []] : [root];
    for (const id of order) {
      for (const child of this.children.get(id) ?? []) order.push(child);
      if (order.length > this.nodes.size) throw new Error('Invalid document hierarchy');
    }
    return order;
  }
}

// Build a projection from IDs and rules only. Fetch titles and content only for permitted IDs.
export class Visibility {
  private readonly visible = new Map<string, AgentAccess>();
  private readonly children = new Map<string | null, string[]>();

  // Independent source grants are checked only for routes encountered in this operation.
  static forAgent(store: DocumentStore, library: string, agent: string, cap: AgentAccess) {
    const readable = new Map<string, boolean>();
    return new Visibility(store.tree.topology(library, agent), cap, id => {
      if (!readable.has(id)) readable.set(id, store.sources.access(library, id, agent) !== 'none');
      return readable.get(id)!;
    });
  }

  constructor(rows: ReturnType<TreeStore['topology']>, cap: AgentAccess, private readonly sourceAllowed?: (id: string) => boolean) {
    const tree = new Hierarchy(rows);
    for (const id of tree.branch(null)) {
      const node = tree.nodes.get(id)!;
      const parent = node.parentId && this.visible.get(node.parentId);
      const inherited = parent ? { source: node.parentId, access: parent } : privatePage;
      const { access } = resolve(inherited, cap, id, node.setting);
      if (access !== 'none') this.visible.set(id, access);
    }
    // Preserve creation order. An explicitly reopened branch has no visible parent.
    for (const { id, parentId } of rows) {
      if (this.visible.has(id)) addChild(this.children, this.parent(parentId), id);
    }
  }

  access(id: string) {
    const access = this.visible.get(id);
    if (!access) throw new PageError('missing');
    return access;
  }

  parent(id: string | null) {
    return id !== null && this.visible.has(id) ? id : null;
  }

  text(value: string) {
    return filterDocumentTargets(value, id => this.visible.has(id), this.sourceAllowed);
  }

  hasChildren(id: string) { return this.children.has(id); }

  list(parent: string | null, cursor: string | null, limit: number) {
    if (parent !== null) this.access(parent);
    const ids = this.children.get(parent) ?? [];
    const start = cursor === null ? 0 : ids.indexOf(cursor) + 1;
    if (cursor && !start) throw new PageError('missing');
    return ids.slice(start, start + limit);
  }

  candidates(root: string | undefined) {
    if (root === undefined) return [...this.visible.keys()];
    this.access(root);
    const ids = [root];
    for (const id of ids) for (const child of this.children.get(id) ?? []) ids.push(child);
    return ids;
  }
}

function ref(node: NamedNode): DocumentRef {
  return { id: node.id, title: node.title };
}

class OwnerTree extends Hierarchy<NamedNode> {
  private readonly assignments = new Map<string, Map<string, Rule>>();
  readonly document: NamedNode;
  readonly branchIds: string[];

  constructor(readonly state: Snapshot, id: string) {
    super(state.nodes);
    this.document = this.get(id);
    this.branchIds = this.branch(id);
    for (const rule of state.rules) {
      const rules = this.assignments.get(rule.agentId) ?? new Map<string, Rule>();
      rules.set(rule.documentId, rule.setting);
      this.assignments.set(rule.agentId, rules);
    }
  }

  private get(id: string) {
    const node = this.nodes.get(id);
    if (!node) throw new PageError('missing');
    return node;
  }

  private inherited(parentId: string | null, cap: AgentAccess, rules?: Map<string, Rule>) {
    let depth = 0;
    while (parentId !== null && rules) {
      if (++depth > this.nodes.size) throw new Error('Invalid document hierarchy');
      const rule = rules.get(parentId);
      if (rule) return resolve(privatePage, cap, parentId, rule);
      parentId = this.get(parentId).parentId;
    }
    return privatePage;
  }

  permissions(retained?: (agent: string, following: Set<string>) => PagePermissions['items'][number]['retainedSources']): PagePermissions {
    const { id, parentId, version } = this.document;
    const items = this.state.agents.map(({ id: agentId, name, access, suggestOnly }) => {
      const rules = this.assignments.get(agentId);
      const inherited = this.inherited(parentId, access, rules);
      const setting = rules?.get(id);
      const effective = resolve(inherited, access, id, setting).access;
      const exceptionRoots: DocumentRef[] = [];
      const following = new Set([id]);
      for (const child of this.branchIds.slice(1)) {
        const node = this.get(child);
        if (!following.has(node.parentId!)) continue;
        if (rules?.has(child)) exceptionRoots.push(ref(node));
        else following.add(child);
      }
      const retainedSources = effective === 'none' ? undefined : retained?.(agentId, following);
      return {
        ...(retainedSources?.length && { retainedSources }),
        agentId, name, access, ...(suggestOnly && { suggestOnly }), setting: setting ?? 'inherit' as const, effective,
        inheritedAccess: inherited.access, inheritedFrom: inherited.source ? ref(this.get(inherited.source)) : null,
        following: following.size - 1, exceptions: this.branchIds.length - following.size, exceptionRoots,
      };
    });
    return { treeVersion: this.state.treeVersion, baseVersion: version, items };
  }

  preview(parentId: string | null) {
    const { document } = this;
    const to = parentId === null ? null : ref(this.get(parentId));
    if (document.parentId === parentId || (parentId && this.branchIds.includes(parentId))) throw new PageError('invalid');
    const changes: Omit<MovePreview['changes'][number], 'attachments' | 'sources'>[] = [];
    let expands = false;
    for (const { id: agentId, name, access, suggestOnly } of this.state.agents) {
      const rules = this.assignments.get(agentId);
      const oldParent = this.inherited(document.parentId, access, rules);
      const newParent = this.inherited(parentId, access, rules);
      const levels = new Map<string, { before: Permission; after: Permission }>();
      for (const id of this.branchIds) {
        const node = this.get(id);
        const parent = id === document.id ? { before: oldParent, after: newParent } : levels.get(node.parentId!)!;
        const rule = rules?.get(id);
        const before = resolve(parent.before, access, id, rule);
        const after = resolve(parent.after, access, id, rule);
        levels.set(id, { before, after });
        if (before.access === after.access && !rule) continue;
        if (rank[after.access] > rank[before.access]) expands = true;
        changes.push({
          document: ref(node), agentId, agentName: name, before: before.access, after: after.access,
          setting: rule ?? 'inherit', ...(suggestOnly && { suggestOnly }),
        });
      }
    }
    return {
      treeVersion: this.state.treeVersion, baseVersion: document.version, document: ref(document),
      from: document.parentId ? ref(this.get(document.parentId)) : null, to,
      subtreeSize: this.branchIds.length, expands, changes,
    };
  }
}

function input(body: unknown, keys: string[]) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(k => !keys.includes(k))) throw new PageError('invalid');
  return body as Record<string, unknown>;
}

function parent(value: unknown) {
  return value === null ? null : identifier(value);
}

export class DocumentTree {
  private readonly signingKey = randomBytes(32);
  constructor(private readonly store: DocumentStore) {}

  private library(actor: string | AgentSession) {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    const library = this.store.library(actor);
    if (!library) throw new PageError('missing');
    return library;
  }

  private withSources(library: string, tree: OwnerTree): PagePermissions {
    const sources = this.store.sources;
    const result = tree.permissions((agent, following) => {
      const ids = new Set<string>();
      for (const doc of following) {
        for (const id of sources.sourceIds(library, doc)) ids.add(id);
        const current = tree.nodes.get(doc)!;
        for (const item of sources.citations(library, doc, current.version)) ids.add(item.sourceId);
      }
      return Array.from(ids).flatMap(id => {
        const access = sources.access(library, id, agent);
        return access === 'none' ? [] : [{ id, title: sources.head(library, id).title, access }];
      });
    });
    result.sourceVersion = sources.version(library);
    return result;
  }

  permissions(actor: string | AgentSession, id: string, includeSources = true) {
    const library = this.library(actor);
    const tree = new OwnerTree(this.store.tree.snapshot(library), identifier(id));
    return includeSources ? this.withSources(library, tree) : tree.permissions();
  }

  agentScope(actor: string | AgentSession, agentId: string): AgentScope {
    const library = this.library(actor);
    const state = this.store.tree.snapshot(library);
    const agent = state.agents.find(item => item.id === agentId);
    if (!agent) throw new AgentError('missing');

    // Each explicit rule starts a group. Count inherited pages only up to the next
    // exception, including branches reopened below a hidden parent.
    const rules = new Map(state.rules.filter(rule => rule.agentId === agentId).map(rule => [rule.documentId, rule.setting]));
    const tree = new Hierarchy(state.nodes);
    const levels = new Map<string, Permission>();
    const groups = new Map<string, AgentScope['documents'][number]>();
    let visibleDocuments = 0;
    for (const id of tree.branch(null)) {
      const node = tree.nodes.get(id)!;
      const parent = node.parentId === null ? privatePage : levels.get(node.parentId)!;
      const level = resolve(parent, agent.access, id, rules.get(id));
      levels.set(id, level);
      if (level.access !== 'none') visibleDocuments++;
      if (level.source === id) {
        groups.set(id, { ...ref(node), access: level.access, following: 0,
          entry: parent.access === 'none' && level.access !== 'none' });
      } else if (level.source) groups.get(level.source)!.following++;
    }
    return {
      agentId, visibleDocuments, documents: [...groups.values()],
      sources: this.store.sources.grantsFor(library, agentId).map(item => ({
        ...item, access: cappedAccess(item.access, agent.access),
      })),
      templates: this.store.templates.list(library, agentId, null, Number.MAX_SAFE_INTEGER)
        .map(({ id, name, version }) => ({ id, name, version })),
      skills: this.store.skills.list(library, agentId, null, Number.MAX_SAFE_INTEGER)
        .map(({ id, name, release }) => ({ id, name, release })),
    };
  }

  private signedPreview(library: string, tree: OwnerTree, parentId: string | null): MovePreview {
    const plan = tree.preview(parentId);
    const { sources, attachments } = this.store;
    const heads = new Map<string, { title: string; version: number; grants: Map<string, AgentAccess> }>();
    const revisions: [string, number, string[]][] = [];
    let fileCount = 0;
    // Count each document's current files once, even when several connections gain access.
    const evidence = new Map(tree.branchIds.map(id => {
      const { version } = tree.nodes.get(id)!;
      const files = attachments.list(library, 'document', id, version).map(({ id, name }) => ({ id, name }));
      fileCount += files.length;
      const links = sources.sourceIds(library, id);
      revisions.push([id, version, links]);
      const linked = new Set(links);
      const cited = new Set(sources.citations(library, id, version).map(item => item.sourceId));
      const related = Array.from(new Set([...linked, ...cited]), sourceId => {
        if (!heads.has(sourceId)) {
          const grants = new Map(sources.grants(library, sourceId).map(item => [item.agentId, item.access]));
          heads.set(sourceId, { ...sources.head(library, sourceId), grants });
        }
        return { id: sourceId, title: heads.get(sourceId)!.title, linked: linked.has(sourceId), cited: cited.has(sourceId) };
      });
      return [id, { files, related }];
    }));
    const caps = new Map(tree.state.agents.map(agent => [agent.id, agent.access]));
    const changes = plan.changes.map(change => {
      const { files, related } = evidence.get(change.document.id)!;
      const cap = caps.get(change.agentId)!;
      const independent = related.map(item => {
        const level = heads.get(item.id)!.grants.get(change.agentId);
        const access: EffectiveAccess = level ? cappedAccess(level, cap) : 'none';
        return { ...item, access };
      });
      return { ...change, attachments: files, sources: independent };
    });
    const preview = { ...plan, attachments: fileCount, sources: heads.size, changes };
    // Even a page or connection absent from the change list can have an independent link or grant.
    const sourceState = Array.from(heads, ([id, head]) => [id, head.version, [...head.grants]]);
    const previewToken = createHmac('sha256', this.signingKey)
      .update(JSON.stringify([library, preview, revisions, sourceState])).digest('hex');
    return { ...preview, previewToken };
  }

  preview(actor: string | AgentSession, id: string, body: unknown) {
    const library = this.library(actor);
    const { parentId } = input(body, ['parentId']);
    return this.signedPreview(library, new OwnerTree(this.store.tree.snapshot(library), identifier(id)), parent(parentId));
  }

  apply(actor: string | AgentSession, id: string, action: 'permissions' | 'move', body: unknown): TreeResult {
    const library = this.library(actor);
    identifier(id);
    const moving = action === 'move';
    const fields = moving ? ['parentId', 'previewToken', 'acceptExpansion'] : ['agentId', 'setting'];
    const data = input(body, ['requestId', 'treeVersion', 'baseVersion', ...fields,
      ...(!moving ? ['sourceVersion', 'syncSourceIds'] : [])]);
    if (data.sourceVersion !== undefined || data.syncSourceIds !== undefined) {
      if (!Array.isArray(data.syncSourceIds) || !Number.isSafeInteger(data.sourceVersion)) throw new PageError('invalid');
      fields.push('sourceVersion', 'syncSourceIds');
    }
    const request = identifier(data.requestId);
    const { treeVersion, baseVersion } = data;
    if (typeof treeVersion !== 'number' || !Number.isSafeInteger(treeVersion) || treeVersion < 1
        || typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion) || baseVersion < 1) {
      throw new PageError('invalid');
    }
    const target = moving ? parent(data.parentId) : null;
    const agentId = moving ? null : identifier(data.agentId);
    const setting = pageSettings.find(value => value === data.setting);
    if (moving ? typeof data.previewToken !== 'string' || typeof data.acceptExpansion !== 'boolean' : !setting) {
      throw new PageError('invalid');
    }
    const fingerprint = createHash('sha256').update(JSON.stringify([
      action, id, treeVersion, baseVersion, ...fields.map(field => data[field]),
    ])).digest('hex');

    return this.store.transaction(() => {
      const previous = this.store.tree.replay(library, request);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new PageError('request_reused');
        return JSON.parse(previous.result) as TreeResult;
      }
      if (this.store.replay(library, request)) throw new PageError('request_reused');
      const tree = new OwnerTree(this.store.tree.snapshot(library), id);
      if (treeVersion !== tree.state.treeVersion || baseVersion !== tree.document.version) {
        throw new PageError('stale_preview');
      }
      if (moving) {
        const preview = this.signedPreview(library, tree, target);
        if (preview.previewToken !== data.previewToken) throw new PageError('stale_preview');
        if (preview.expands && !data.acceptExpansion) throw new PageError('invalid');
        this.store.tree.move(library, id, target);
      } else {
        if (!tree.state.agents.some(item => item.id === agentId)) throw new PageError('missing');
        if (Array.isArray(data.syncSourceIds)) {
          const preview = this.withSources(library, tree);
          if (data.sourceVersion !== preview.sourceVersion) throw new PageError('stale_preview');
          const rule = preview.items.find(item => item.agentId === agentId)!;
          const after = setting === 'inherit' ? rule.inheritedAccess : setting === 'write' ? rule.access : setting!;
          const selected = data.syncSourceIds.map(identifier);
          if (new Set(selected).size !== selected.length) throw new PageError('invalid');
          for (const source of selected) {
            const retained = rule.retainedSources?.find(item => item.id === source);
            if (!retained || rank[after] >= rank[rule.effective] || rank[after] >= rank[retained.access]) {
              throw new PageError('invalid');
            }
            this.store.sources.grant(library, source, agentId!, after);
          }
        }
        this.store.tree.setPermission(library, id, agentId!, setting!);
      }
      const result = {
        documentId: id, parentId: moving ? target : tree.document.parentId,
        treeVersion: this.store.tree.version(library), baseVersion,
      };
      this.store.tree.record(library, request, fingerprint, JSON.stringify(result));
      return result;
    });
  }
}
