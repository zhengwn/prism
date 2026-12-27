import { expect, onTestFinished, test } from 'vitest';
import type { EffectiveAccess, PageSetting } from '../../packages/contracts/src/index.js';
import { Agents, Documents } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

type Parent = number | null;
type Step = [agent: number, page: number, setting: PageSetting] | [page: number, parent: Parent];

// The model knows only creation indices, a parent per page and each agent's explicit choices.
function ancestors(parents: Parent[], page: Parent) {
  const path: number[] = [];
  for (let n = page; n !== null; n = parents[n] ?? null) {
    if (path.includes(n)) throw new Error('Cycle in test scenario');
    path.push(n);
  }
  return path;
}

test('page-by-page ancestor lookup agrees with permissions, browsing and move previews across 30 changes', () => {
  const storage = openMemoryStorage();
  onTestFinished(() => storage.close());
  const owner = 'owner';
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const docs = new Documents(storage.documents);
  const agents = new Agents(storage.agents);
  let parents: Parent[] = [null, null, null, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 12, 17];
  const ids: string[] = [];
  const id = (n: Parent) => n === null ? null : ids[n]!;
  for (const [n, parent] of parents.entries()) {
    ids.push(docs.write(owner, null, {
      requestId: 'page-' + n, baseVersion: 0, title: '文档 ' + n, parentId: id(parent),
    }).id);
  }
  const actors = (['read', 'create', 'write'] as const).map((cap, root) => {
    const { connection, apiKey } = agents.create(owner, { name: cap, access: cap, rootId: ids[root] });
    const rules = new Map<number, PageSetting>([[root, cap === 'read' ? 'read' : 'write']]);
    function access(tree: Parent[], page: Parent): EffectiveAccess {
      for (const n of ancestors(tree, page)) {
        const rule = rules.get(n);
        if (rule === 'none' || rule === 'read') return rule;
        if (rule === 'write') return cap;
      }
      return 'none';
    }
    return { rules, access, session: agents.authenticate(apiKey), agentId: connection.id };
  });

  function verify(step: number) {
    const permissions = ids.map(key => docs.tree.permissions(owner, key).items);
    for (const { access, rules, agentId, session } of actors) {
      const levels = ids.map((_, n) => access(parents, n));
      const visible = ids.flatMap((key, n) => {
        const parent = parents[n] ?? null;
        const inherited = access(parents, parent);
        const from = ancestors(parents, parent).find(i => rules.has(i));
        expect(permissions[n]!.find(item => item.agentId === agentId), 'step ' + step + ', page ' + n).toMatchObject({
          setting: rules.get(n) ?? 'inherit', effective: levels[n], inheritedAccess: inherited,
          inheritedFrom: from === undefined ? null : { id: id(from) },
        });
        if (levels[n] === 'none') return [];
        return [{
          id: key, access: levels[n], parentId: inherited === 'none' ? null : id(parent),
          hasChildren: parents.some((p, i) => p === n && levels[i] !== 'none'),
        }];
      });
      const scope = docs.tree.agentScope(owner, agentId);
      expect(scope.visibleDocuments, 'step ' + step).toBe(visible.length);
      expect(scope.documents).toHaveLength(rules.size);
      for (const n of rules.keys()) {
        const following = parents.filter((_, child) => child !== n
          && ancestors(parents, child).find(i => rules.has(i)) === n).length;
        expect(scope.documents.find(doc => doc.id === id(n)), 'step ' + step).toMatchObject({
          access: levels[n], following, entry: levels[n] !== 'none' && access(parents, parents[n] ?? null) === 'none',
        });
      }
      for (const parent of [null, ...visible.map(item => item.id)]) {
        const page = docs.list(session, parent === null ? {} : { parentId: parent });
        expect(page.items, 'step ' + step).toMatchObject(visible.filter(item => item.parentId === parent));
        expect(page.next).toBeNull();
      }
    }
  }

  // Move older branches under newer parents, move one of those parents, then detach branches again.
  const steps: Step[] = [
    [0, 3, 'none'], [0, 9, 'write'], [1, 4, 'write'], [2, 7, 'read'], [2, 17, 'write'],
    [1, 8, 'write'], [0, 6, 'read'], [2, 11, 'none'], [4, 23], [5, 18],
    [6, 20], [0, 3, 'inherit'], [3, 7], [1, 4, 'inherit'], [1, 2, 'read'],
    [0, 2, 'write'], [2, 5, 'write'], [4, 14], [5, 0], [6, null],
    [2, 11, 'inherit'], [2, 7, 'inherit'], [1, 3, 'none'], [3, 19], [3, 1],
    [1, 3, 'inherit'], [6, 1], [9, 18], [1, 9, 'read'], [4, null],
  ];
  verify(0);
  for (const [index, step] of steps.entries()) {
    const requestId = 'change-' + index;
    if (step.length === 3) {
      const [actor, n, setting] = step;
      const { rules, agentId } = actors[actor]!;
      const { treeVersion, baseVersion } = docs.tree.permissions(owner, ids[n]!);
      docs.tree.apply(owner, ids[n]!, 'permissions', { agentId, setting, treeVersion, baseVersion, requestId });
      if (setting === 'inherit') rules.delete(n);
      else rules.set(n, setting);
    } else {
      const [n, parent] = step;
      const parentId = id(parent);
      const next = [...parents];
      next[n] = parent;
      const preview = docs.tree.preview(owner, ids[n]!, { parentId });
      const branch = parents.flatMap((_, i) => ancestors(parents, i).includes(n) ? [i] : []);
      expect(preview.subtreeSize).toBe(branch.length);
      const changes = actors.flatMap(({ agentId, access, rules }) => branch.flatMap(i => {
        const before = access(parents, i);
        const after = access(next, i);
        if (before === after && !rules.has(i)) return [];
        return [{ agentId, document: { id: id(i) }, before, after, setting: rules.get(i) ?? 'inherit' }];
      }));
      expect(preview.changes).toHaveLength(changes.length);
      for (const change of changes) expect(preview.changes).toContainEqual(expect.objectContaining({
        ...change, document: expect.objectContaining(change.document),
      }));
      const expands = changes.some(({ before, after }) => after !== 'none' && (before === 'none'
        || before === 'read' && after !== 'read'));
      expect(preview.expands).toBe(expands);
      const { treeVersion, baseVersion, previewToken } = preview;
      docs.tree.apply(owner, ids[n]!, 'move', {
        parentId, treeVersion, baseVersion, previewToken, requestId, acceptExpansion: expands,
      });
      expect(docs.read(owner, ids[n]!)).toMatchObject({ parentId, version: 1 });
      parents = next;
    }
    verify(index + 1);
  }
});
