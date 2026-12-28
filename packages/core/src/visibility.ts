import { filterDocumentTargets, type AgentAccess, type EffectiveAccess, type PageSetting } from '@prism/contracts';
import { PageError } from './page-input.js';

type Node = { id: string; parentId: string | null };
export type NamedNode = Node & { title: string; version: number };
export type Rule = Exclude<PageSetting, 'inherit'>;
type RuleNode = Node & { setting: Rule | null };
type Assignment = { documentId: string; agentId: string; setting: Rule };
export type Snapshot = {
  treeVersion: number;
  nodes: NamedNode[];
  agents: { id: string; name: string; access: AgentAccess; suggestOnly?: true }[];
  rules: Assignment[];
};
export interface TreeStore {
  topology(library: string, agentId: string): RuleNode[];
  lineage(library: string, agentId: string, id: string): RuleNode[];
  browse(library: string, agentId: string, parent: string | null, cursor: string | null, limit: number):
    Iterable<RuleNode & { hasChildren: boolean }>;
  scope(library: string, agentId: string): {
    access: AgentAccess; nodes: (Node & { children: number; rule: { setting: Rule; title: string } | null })[];
  } | undefined;
  snapshot(library: string): Snapshot;
  version(library: string): number;
  setPermission(library: string, id: string, agentId: string, setting: PageSetting): void;
  move(library: string, id: string, parentId: string | null): void;
  replay(library: string, request: string): { fingerprint: string; result: string } | undefined;
  record(library: string, request: string, fingerprint: string, result: string): void;
}

export type Permission = { source: string | null; access: EffectiveAccess };
export const privatePage: Permission = { source: null, access: 'none' };

export function resolve(inherited: Permission, cap: AgentAccess, id: string, rule?: Rule | null): Permission {
  if (!rule) return inherited;
  return { source: id, access: rule === 'write' ? cap : rule };
}

function addChild(children: Map<string | null, string[]>, parent: string | null, id: string) {
  const siblings = children.get(parent);
  if (siblings) siblings.push(id);
  else children.set(parent, [id]);
}

export class Hierarchy<T extends Node> {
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

export interface SourceAccess {
  access(library: string, id: string, agent: string): EffectiveAccess;
}

export type VisibilityStore = {
  tree: Pick<TreeStore, 'topology' | 'lineage' | 'browse'>;
  sources: SourceAccess;
};

type AgentTree = { tree: VisibilityStore['tree']; library: string; agent: string };

// Build a projection from IDs and rules only. Fetch titles and content only for permitted IDs.
export class Visibility {
  private readonly visible = new Map<string, AgentAccess>();
  private readonly children = new Map<string | null, string[]>();
  private partial: (AgentTree & { checked: Map<string, string | null>; parents: Map<string, boolean> }) | undefined;

  // Independent source grants are checked only for routes encountered in this operation.
  static forAgent(store: VisibilityStore, library: string, agent: string, cap: AgentAccess) {
    const readable = new Map<string, boolean>();
    return new Visibility({ tree: store.tree, library, agent }, cap, id => {
      if (!readable.has(id)) readable.set(id, store.sources.access(library, id, agent) !== 'none');
      return readable.get(id)!;
    });
  }

  constructor(input: RuleNode[] | AgentTree, private readonly cap: AgentAccess, private readonly sourceAllowed?: (id: string) => boolean) {
    if (Array.isArray(input)) this.project(input);
    else this.partial = { ...input, checked: new Map(), parents: new Map() };
  }

  private project(rows: RuleNode[]) {
    const tree = new Hierarchy(rows);
    for (const id of tree.branch(null)) {
      const node = tree.nodes.get(id)!;
      const parent = node.parentId && this.visible.get(node.parentId);
      const inherited = parent ? { source: node.parentId, access: parent } : privatePage;
      const { access } = resolve(inherited, this.cap, id, node.setting);
      this.partial?.checked.set(id, node.parentId);
      if (access === 'none') this.visible.delete(id);
      else this.visible.set(id, access);
    }
    if (this.partial) return;
    // Preserve creation order. An explicitly reopened branch has no visible parent.
    for (const { id, parentId } of rows) {
      if (this.visible.has(id)) addChild(this.children, this.parent(parentId), id);
    }
  }

  complete() {
    if (!this.partial) return;
    const { tree, library, agent } = this.partial;
    this.partial = undefined;
    this.visible.clear();
    this.project(tree.topology(library, agent));
  }

  // A read typically touches just one path and a few linked targets. Never retain
  // these decisions across operations. Bound lookups for pages with many links.
  private check(id: string) {
    if (!this.partial || this.partial.checked.has(id)) return;
    if (this.partial.checked.size >= 256) return this.complete();
    const { tree, library, agent, checked } = this.partial;
    checked.set(id, null);
    this.project(tree.lineage(library, agent, id));
  }

  access(id: string) {
    this.check(id);
    const access = this.visible.get(id);
    if (!access) throw new PageError('missing');
    return access;
  }

  parent(id: string | null) {
    if (id !== null) this.check(id);
    return id !== null && this.visible.has(id) ? id : null;
  }

  text(value: string) {
    return filterDocumentTargets(value, id => this.parent(id) !== null, this.sourceAllowed);
  }

  // Links and structured citations share only this operation's grant cache.
  canReadSource(id: string) {
    return this.sourceAllowed?.(id) ?? false;
  }

  hasChildren(id: string) {
    const known = this.partial?.parents.get(id);
    if (known !== undefined) return known;
    this.complete();
    return this.children.has(id);
  }

  list(parent: string | null, cursor: string | null, limit: number) {
    const inherited = parent === null ? privatePage : { source: parent, access: this.access(parent) };
    if (cursor !== null) this.access(cursor);
    if (this.partial) {
      const { tree, library, agent, checked, parents } = this.partial;
      if (cursor !== null && this.parent(checked.get(cursor)!) !== parent) throw new PageError('missing');
      const ids: string[] = [];
      for (const node of tree.browse(library, agent, parent, cursor, limit)) {
        if (parent === null && node.parentId !== null) {
          // Only a reachable grant below a hidden parent starts a separate branch.
          this.check(node.id);
          if (!this.partial) break;
          if (!this.visible.has(node.id) || this.visible.has(node.parentId)) continue;
        } else {
          const { access } = resolve(inherited, this.cap, node.id, node.setting);
          if (access === 'none') continue;
          this.visible.set(node.id, access);
        }
        checked.set(node.id, node.parentId);
        parents.set(node.id, node.hasChildren);
        ids.push(node.id);
        if (ids.length === limit) break;
      }
      if (this.partial) return ids;
    }
    const ids = this.children.get(parent) ?? [];
    const start = cursor === null ? 0 : ids.indexOf(cursor) + 1;
    if (cursor && !start) throw new PageError('missing');
    return ids.slice(start, start + limit);
  }

  candidates(root: string | undefined) {
    this.complete();
    if (root === undefined) return [...this.visible.keys()];
    this.access(root);
    const ids = [root];
    for (const id of ids) for (const child of this.children.get(id) ?? []) ids.push(child);
    return ids;
  }
}
