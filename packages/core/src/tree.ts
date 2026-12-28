import { ownerLibrary, type Actor } from './access.js';
import { createHmac, randomBytes } from 'node:crypto';
import {
  pageSettings, type AgentAccess, type AgentScope, type DocumentRef, type EffectiveAccess, type MovePreview, type PagePermissions,
  type TreeResult,
} from '@prism/contracts';
import { AgentError, cappedAccess } from './agents.js';
import type { PageStore } from './page-store.js';
import type { AttachmentStore } from './attachments.js';
import type { SourceStore } from './sources.js';
import type { SkillStore } from './skills.js';
import type { TemplateStore } from './templates.js';
import { Hierarchy, privatePage, resolve, type TreeStore, type Permission, type NamedNode, type Rule, type Snapshot } from './visibility.js';
import { fields, identifier, identifiers, listInput, PageError, positive } from './page-input.js';
import { once, type WriteStore } from './requests.js';

const rank = { none: 0, read: 1, create: 2, write: 3 };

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

function parent(value: unknown) {
  return value === null ? null : identifier(value);
}

type TreeDependencies = WriteStore & Pick<PageStore, 'snapshot'> & {
  tree: Pick<TreeStore, 'snapshot' | 'version' | 'move' | 'scope' | 'setPermission'>;
  sources: Pick<SourceStore, 'head' | 'sourceIds' | 'citations' | 'access' | 'grantsFor' | 'grants' | 'version' | 'grant'>;
  attachments: Pick<AttachmentStore, 'list'>;
  templates: Pick<TemplateStore, 'list'>;
  skills: Pick<SkillStore, 'list'>;
};

export class DocumentTree {
  private readonly signingKey = randomBytes(32);
  constructor(private readonly store: TreeDependencies) {}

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

  permissions(actor: Actor, id: string, includeSources = true) {
    // A descendant can change its cited sources without changing this page or the tree version.
    return this.store.snapshot(() => {
      const library = ownerLibrary(this.store, actor);
      const tree = new OwnerTree(this.store.tree.snapshot(library), identifier(id));
      return includeSources ? this.withSources(library, tree) : tree.permissions();
    });
  }

  agentScope(actor: Actor, agentId: string): AgentScope {
    return this.store.snapshot(() => this.scopeSnapshot(ownerLibrary(this.store, actor), agentId));
  }

  private scopeSnapshot(library: string, agentId: string): AgentScope {
    const agent = this.store.tree.scope(library, agentId);
    if (!agent) throw new AgentError('missing');

    // Each explicit rule starts a group. Count inherited pages only up to the next
    // exception, including branches reopened below a hidden parent.
    const tree = new Hierarchy(agent.nodes);
    const levels = new Map<string, Permission>();
    const groups = new Map<string, AgentScope['documents'][number]>();
    let visibleDocuments = 0;
    for (const id of tree.branch(null)) {
      const node = tree.nodes.get(id)!;
      const parent = node.parentId === null ? privatePage : levels.get(node.parentId)!;
      const { rule } = node;
      // Every omitted child is a leaf inheriting this node's effective level.
      const leaves = node.children - (tree.children.get(id)?.length ?? 0);
      const level = resolve(parent, agent.access, id, rule?.setting);
      levels.set(id, level);
      if (level.access !== 'none') visibleDocuments += leaves + 1;
      if (rule) {
        groups.set(id, { id, title: rule.title, access: level.access, following: leaves,
          entry: parent.access === 'none' && level.access !== 'none' });
      } else if (level.source) groups.get(level.source)!.following += leaves + 1;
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

  preview(actor: Actor, id: string, body: unknown) {
    return this.store.snapshot(() => {
      const library = ownerLibrary(this.store, actor);
      const { parentId } = fields(body, ['parentId']);
      return this.signedPreview(library, new OwnerTree(this.store.tree.snapshot(library), identifier(id)), parent(parentId));
    });
  }

  apply(actor: Actor, id: string, action: 'permissions' | 'move', body: unknown): TreeResult {
    const library = ownerLibrary(this.store, actor);
    identifier(id);
    const moving = action === 'move';
    const changeFields = moving ? ['parentId', 'previewToken', 'acceptExpansion'] : ['agentId', 'setting'];
    const data = fields(body, ['requestId', 'treeVersion', 'baseVersion', ...changeFields,
      ...(!moving ? ['sourceVersion', 'syncSourceIds'] : [])]);
    if (data.sourceVersion !== undefined || data.syncSourceIds !== undefined) {
      if (!Number.isSafeInteger(data.sourceVersion)) throw new PageError('invalid');
      // Preserve submitted order in the receipt. Check ID semantics after replay.
      data.syncSourceIds = listInput(data.syncSourceIds, value => value);
      changeFields.push('sourceVersion', 'syncSourceIds');
    }
    const request = identifier(data.requestId);
    const treeVersion = positive(data.treeVersion);
    const baseVersion = positive(data.baseVersion);
    const target = moving ? parent(data.parentId) : null;
    const agentId = moving ? null : identifier(data.agentId);
    const setting = pageSettings.find(value => value === data.setting);
    if (moving ? typeof data.previewToken !== 'string' || typeof data.acceptExpansion !== 'boolean' : !setting) {
      throw new PageError('invalid');
    }
    const payload = [action, id, treeVersion, baseVersion, ...changeFields.map(field => data[field])];
    return this.store.transaction(() => once(this.store, library, request, payload, () => {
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
        if (data.syncSourceIds !== undefined) {
          const preview = this.withSources(library, tree);
          if (data.sourceVersion !== preview.sourceVersion) throw new PageError('stale_preview');
          const rule = preview.items.find(item => item.agentId === agentId)!;
          const after = setting === 'inherit' ? rule.inheritedAccess : setting === 'write' ? rule.access : setting!;
          const selected = identifiers(data.syncSourceIds);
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
      return {
        documentId: id, parentId: moving ? target : tree.document.parentId,
        treeVersion: this.store.tree.version(library), baseVersion,
      };
    }));
  }
}
