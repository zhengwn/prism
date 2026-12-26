import { randomUUID } from 'node:crypto';
import { expect, onTestFinished, test } from 'vitest';
import { Agents, Documents, SkillChanged } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const owner = 'test-owner';
const draft = {
  action: 'draft', name: '项目经验沉淀', description: 'Use Prism for project reviews.',
  body: '先查重。仅保存可复验的结论。标明未验证范围。',
};
const request = (baseVersion: number, data: object) => ({ requestId: randomUUID(), baseVersion, ...data });

function setup() {
  const db = openMemoryStorage();
  onTestFinished(() => db.close());
  db.auth.createOwner(owner, 'Test', 'disabled');
  const docs = new Documents(db.documents);
  const agents = new Agents(db.agents);
  const root = docs.write(owner, null, request(0, { title: 'Atlas' }));
  const second = docs.write(owner, null, request(0, { title: 'Boreal' }));
  function connection(rootId: string, access: 'read' | 'create' | 'write') {
    const { connection, apiKey } = agents.create(owner, { rootId, name: 'B', access });
    return { id: connection.id, actor: agents.authenticate(apiKey) };
  }
  const a = connection(root.id, 'create');
  const b = connection(second.id, 'read');
  return { docs, skills: docs.skills, root, second, agents, a, b, connection };
}

test('a private edit preserves the released audience, and rollback cannot silently revive an old grant', () => {
  const { skills, root, a, b, connection } = setup();
  const first = request(0, draft);
  const rule = skills.write(owner, null, first);
  expect(skills.write(owner, null, first)).toEqual(rule);
  expect(skills.list(a.actor).items).toEqual([]);
  expect(() => skills.detail(a.actor, rule.id)).toThrow('forbidden');
  expect(() => skills.write(a.actor, rule.id, request(1, draft))).toThrow('forbidden');
  expect(() => skills.export(owner, rule.id, 1)).toThrow('missing');

  const publish = request(1, { ...draft, action: 'publish', agentIds: [a.id] });
  const shared = skills.write(owner, rule.id, publish);
  expect(shared).toMatchObject({ release: 1, version: 2, publishedVersion: 2 });
  const original = skills.list(a.actor);
  expect(original.items).toEqual([{ skillId: rule.id, name: draft.name, description: draft.description, version: 1 }]);
  const c = connection(root.id, 'write');
  expect(skills.list(c.actor)).toEqual({ items: [], next: null });
  const privateChange = request(2, { ...draft, name: '草稿', body: '未获批准' });
  const edited = skills.write(owner, rule.id, privateChange);
  expect(edited).toMatchObject({ publishedVersion: 2, release: 1, version: 3, agentIds: [a.id] });
  expect(skills.write(owner, rule.id, publish)).toEqual(shared);
  expect(skills.list(a.actor)).toEqual(original);
  expect(skills.get(a.actor, rule.id).body).toBe(draft.body);
  expect(skills.export(owner, rule.id, 1)).not.toContain('未获批准');
  expect(() => skills.write(owner, rule.id, request(2, draft))).toThrow('conflict');
  expect(() => skills.write(owner, rule.id, request(3, { action: 'rollback', sourceVersion: 3, agentIds: [a.id] }))).toThrow('invalid');
  skills.write(owner, rule.id, request(3, { ...draft, action: 'publish', agentIds: [b.id], body: '新规则' }));
  expect(() => skills.get(a.actor, rule.id, 1)).toThrow('missing');
  expect(() => skills.get(b.actor, rule.id, 1)).toThrow(SkillChanged);
  const reverted = skills.write(owner, rule.id, request(4, { action: 'rollback', sourceVersion: 2, agentIds: [c.id] }));
  expect(reverted).toMatchObject({ version: 5, release: 3, rollbackFrom: 2, body: draft.body, agentIds: [c.id] });
  expect(skills.list(a.actor)).toEqual({ items: [], next: null });
  expect(() => skills.get(b.actor, rule.id)).toThrow('missing');
  expect(skills.get(c.actor, rule.id, 3).body).toBe(draft.body);
  skills.write(owner, rule.id, request(5, { action: 'disable' }));
  expect(() => skills.get(c.actor, rule.id)).toThrow('missing');
  expect(skills.list(c.actor).next).toBeNull();
  expect(skills.detail(owner, rule.id, 3).entry.body).toBe('未获批准');
});

test('a rule cannot grant its suggested parent or template and removed targets disappear from live lookups', () => {
  const { docs, skills, root, a, b } = setup();
  const template = docs.templates.write(owner, null, request(0, {
    name: '实践', description: '', markdown: '## 实测', fields: [], agentIds: [a.id],
  }));
  const entry = skills.write(owner, null, request(0, {
    ...draft, action: 'publish', parentId: root.id, templateId: template.id, agentIds: [a.id, b.id],
    body: '查看 #doc/' + root.id + ' 并更新。', description: 'Rule: "check" # Private',
  }));
  expect(skills.get(a.actor, entry.id)).toMatchObject({ parentId: root.id, templateId: template.id });
  const restricted = skills.get(b.actor, entry.id);
  expect(restricted).not.toHaveProperty('parentId');
  expect(restricted).not.toHaveProperty('templateId');
  expect(restricted.body).toContain('#unavailable');
  expect(() => docs.read(b.actor, root.id)).toThrow('missing');
  expect(() => docs.templates.get(b.actor, template.id)).toThrow('missing');
  const file = skills.export(owner, entry.id, 1);
  expect(file).toContain('description: ' + JSON.stringify(entry.description));
  expect(file).not.toContain(root.id);
  expect(file).not.toContain(template.id);
  const { treeVersion, baseVersion, sourceVersion, previewToken } = docs.trash.preview(owner, root.id, 'trash');
  docs.trash.apply(owner, root.id, request(baseVersion, { treeVersion, sourceVersion, previewToken, operation: 'trash' }));
  expect(skills.get(a.actor, entry.id)).not.toHaveProperty('parentId');
  docs.templates.write(owner, template.id, request(1, { name: '改', description: '', markdown: '修改', fields: [], agentIds: [] }));
  expect(skills.get(a.actor, entry.id)).not.toHaveProperty('templateId');
  expect(skills.write(owner, entry.id, request(1, { action: 'disable' })).publishedVersion).toBeNull();
});

test('suggestions do not change a published release, and request retries require a currently authorized principal', () => {
  const { docs, agents, skills, a, b } = setup();
  const rule = skills.write(owner, null, request(0, { ...draft, action: 'publish', agentIds: [a.id, b.id] }));
  const proposal = { requestId: randomUUID(), version: 1, text: '改进建议：加入验证步骤。' };
  expect(() => skills.suggest(b.actor, rule.id, proposal)).toThrow('forbidden');
  const receipt = skills.suggest(a.actor, rule.id, proposal);
  expect(skills.suggest(a.actor, rule.id, proposal)).toEqual(receipt);
  expect(() => skills.suggest(a.actor, rule.id, { ...proposal, text: '其他建议' })).toThrow('request_reused');
  expect(skills.detail(owner, rule.id).suggestions).toMatchObject([{ ...receipt, text: proposal.text }]);
  expect(JSON.stringify(skills.get(b.actor, rule.id))).not.toContain(proposal.text);
  expect(skills.get(a.actor, rule.id, 1).body).toBe(draft.body);
  expect(() => docs.write(owner, null, { requestId: rule.id, baseVersion: 0, title: 'a', skillId: rule.id })).toThrow('invalid');
  agents.revoke(owner, a.id);
  expect(() => skills.suggest(a.actor, rule.id, proposal)).toThrow('unauthorized');
  expect(() => skills.list(a.actor)).toThrow('unauthorized');
  expect(skills.detail(owner, rule.id).suggestions).toHaveLength(1);
});

test('server rejects forged audience, version, action, hidden target and sharing with revoked connections', () => {
  const { docs, skills, a, b, agents } = setup();
  agents.revoke(owner, a.id);
  for (const invalid of [
    { agentIds: [b.id] }, { name: 'bad\nheader' }, { publishedVersion: 1 }, { release: 9 }, { body: '🚀'.repeat(16385) },
    { name: '' }, { description: '' }, { body: ' ' }, { action: 'disable' }, { action: 'rollback' }, { action: 'execute' },
    { action: 'publish' }, { action: 'publish', agentIds: [] }, { action: 'publish', agentIds: [b.id, b.id] },
  ]) expect(() => skills.write(owner, null, request(0, { ...draft, ...invalid }))).toThrow('invalid');
  for (const invalid of [{ parentId: 'missing' }, { templateId: 'missing' }, { action: 'publish', agentIds: [a.id] }]) {
    expect(() => skills.write(owner, null, request(0, { ...draft, ...invalid }))).toThrow('missing');
  }
  const create = request(0, draft);
  skills.write(owner, null, create);
  expect(() => docs.write(owner, null, { requestId: create.requestId, baseVersion: 0, title: 'collision' })).toThrow('request_reused');
  expect(skills.list(owner).items).toHaveLength(1);
});
