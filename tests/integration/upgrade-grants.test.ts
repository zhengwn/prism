import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { Agents, Documents } from '../../packages/core/src/index.js';
import { agentStore } from '../../packages/database/src/agents.js';
import { openStorage, upgradeStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { createOAuthResource } from '../../packages/mcp/src/oauth.js';
import { schemaFourteen } from './storage-schema.js';

const owner = 'owner';
const request = (baseVersion: number) => ({ requestId: randomUUID(), baseVersion });

function upgraded() {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'prism-upgrade-grants-'));
  onTestFinished(() => dir.remove());
  const seed = openStorage(dir.path);
  const root = (() => {
    try {
      seed.auth.createOwner(owner, 'Tester', 'disabled');
      return new Documents(seed.documents).write(owner, null, {
        ...request(0), title: 'Atlas', markdown: '# 🧭\r\n\r\n最初的范围\r\n\r\n其他段落',
      });
    } finally {
      seed.close();
    }
  })();

  const grantId = randomUUID();
  const old = new Database(join(dir.path, 'prism.db'));
  const { key, grant, creator, reader } = (() => {
    try {
      schemaFourteen(old);
      const legacy = new Agents(agentStore(old));
      const input = { rootId: root.id, name: 'API', access: 'write' };
      return {
        key: legacy.create(owner, input),
        grant: legacy.approveOAuth(owner, { ...input, name: 'OAuth' }, 'example', grantId),
        creator: legacy.create(owner, { ...input, access: 'create' }),
        reader: legacy.create(owner, { ...input, access: 'read' }),
      };
    } finally {
      old.close();
    }
  })();

  expect(upgradeStorage(dir.path)).toBeTruthy();
  const current = openStorage(dir.path);
  onTestFinished(() => current.close());
  const agents = new Agents(current.agents);
  const docs = new Documents(current.documents);
  function set(agentId: string, setting: 'write' | 'read' | 'none') {
    const { baseVersion, treeVersion } = docs.tree.permissions(owner, root.id);
    docs.tree.apply(owner, root.id, 'permissions', { ...request(baseVersion), agentId, setting, treeVersion });
  }
  function replace(markdown: string) {
    const { anchors, revision } = docs.references(owner, root.id);
    const anchorId = anchors.find(item => item.kind === 'paragraph')!.id;
    return { ...request(revision), replace: { anchorId, markdown } };
  }
  return { current, root, agents, docs, grantId, grant, creator, reader, key, set, replace };
}

test('schema 14 API keys and OAuth grants keep identity; replacement needs both current write access and token scope', async () => {
  const { key, grant, grantId, agents, creator, reader, docs, root, set, replace } = upgraded();
  const api = agents.authenticate(key.apiKey);
  const oauth = agents.authenticateOAuth('example', grantId, owner);
  expect(api.authorize()).toMatchObject({ id: key.connection.id, access: 'write' });
  expect(oauth.authorize()).toMatchObject({ id: grant.id, access: 'write' });
  expect(agents.list(owner).some(item => item.suggestOnly)).toBe(false);
  const origin = 'https://example.invalid';
  async function scoped(...scopes: string[]) {
    const resource = createOAuthResource(origin, async () => ({
      clientId: 'example', audience: origin + '/mcp', scopes, session: oauth, expiresAt: Math.floor(Date.now() / 1000) + 300,
    }));
    const session = await resource.authenticate('Bearer synthetic');
    if (session instanceof Response) throw new Error('Expected a scoped grant');
    return session;
  }
  const full = await scoped('prism:read', 'prism:create', 'prism:write');
  const first = replace('旧密钥修订');
  for (const actor of [agents.authenticate(reader.apiKey), agents.authenticate(creator.apiKey),
    await scoped('prism:read'), await scoped('prism:read', 'prism:create')]) {
    expect(() => docs.write(actor, root.id, first)).toThrow('forbidden');
  }
  const saved = docs.write(api, root.id, first);
  expect(saved).toMatchObject({ version: 2, authorId: key.connection.id, markdown: root.markdown.replace('最初的范围', '旧密钥修订') });
  const second = replace('旧授权修订');
  set(grant.id, 'read');
  expect(() => docs.write(full, root.id, second)).toThrow('forbidden');
  set(grant.id, 'write');
  expect(docs.write(full, root.id, second)).toMatchObject({
    version: 3, authorId: grant.id, markdown: root.markdown.replace('最初的范围', '旧授权修订'),
  });
  expect(docs.write(api, root.id, first)).toEqual(saved);
  set(key.connection.id, 'read');
  expect(() => docs.write(api, root.id, first)).toThrow('forbidden');
  agents.revoke(owner, grant.id);
  expect(() => docs.write(full, root.id, second)).toThrow('unauthorized');
  expect(docs.read(owner, root.id).version).toBe(3);
});

test('a write rule cannot elevate a suggestion key through documents, evidence, files, skills or approval', () => {
  const { current, agents, docs, root, set, replace } = upgraded();
  const input = { rootId: root.id, access: 'suggest', name: 'Reviewer' };
  expect(() => agents.approveOAuth(owner, input, 'app', randomUUID())).toThrow('invalid');
  expect(() => agents.create(owner, { ...input, access: 'write', suggestOnly: true })).toThrow('invalid');
  const { connection, apiKey } = agents.create(owner, input);
  const actor = agents.authenticate(apiKey);
  set(connection.id, 'write');
  expect(docs.tree.permissions(owner, root.id).items.find(item => item.agentId === connection.id))
    .toMatchObject({ setting: 'write', access: 'read', effective: 'read' });

  const content = { title: '附录', text: '原始材料', documentId: root.id, documentVersion: 1 };
  const source = docs.sources.write(owner, null, { ...request(0), ...content });
  const rule = docs.skills.write(owner, null, {
    ...request(0), action: 'publish', agentIds: [connection.id], name: '规则', description: '用途', body: '核对来源',
  });
  expect(docs.sources.read(actor, source.id).text).toBe(content.text);
  expect(docs.skills.get(actor, rule.id).body).toBe(rule.body);
  const assignment = docs.sources.permissions(owner, source.id);
  expect(assignment.items.find(item => item.agentId === connection.id)?.effective).toBe('read');
  expect(() => docs.sources.grant(owner, source.id, {
    ...request(1), sourceVersion: assignment.sourceVersion, agentId: connection.id, access: 'write',
  })).toThrow('invalid');
  const generation = current.documents.delivery.generation();
  const linked = docs.sources.linked(actor, root.id);
  const edit = replace('待审核修订');
  const submission = docs.reviews.submit(actor, {
    ...request(1), documentId: root.id, kind: 'paragraph', ...edit.replace,
  });
  const decision = { ...request(1), decision: 'accept' };
  for (const operation of [
    () => docs.write(actor, root.id, edit),
    () => docs.write(actor, null, { ...request(0), title: '子页', parentId: root.id }),
    () => docs.sources.write(actor, null, { ...request(0), ...content, text: '新资料' }),
    () => docs.sources.write(actor, source.id, { ...request(1), title: '更改', text: '新快照' }),
    () => docs.sources.associate(actor, root.id, {
      ...request(1), sourceVersion: linked.sourceVersion, sourceId: source.id, linked: false,
    }),
    () => docs.attachments.upload(actor, { id: randomUUID(), offset: 0, size: 1, name: 'file' }, new Uint8Array(1)),
    () => docs.skills.suggest(actor, rule.id, { requestId: randomUUID(), version: 1, text: '更改规则' }),
    () => docs.templates.write(actor, null, { ...request(0), name: '模板', markdown: '内容' }),
    () => docs.reviews.decide(actor, submission.submissionId, decision),
    () => docs.reviews.confirm(actor, root.id, request(1)),
    () => docs.restore(actor, root.id, { ...request(2), sourceVersion: 1 }),
  ]) expect(operation).toThrow('forbidden');
  set(connection.id, 'none');
  expect(() => docs.reviews.decide(owner, submission.submissionId, decision)).toThrow('conflict');
  expect(docs.reviews.list(owner).items[0]?.canAccept).toBe(false);
  expect(docs.read(owner, root.id)).toEqual(root);
  expect(docs.sources.read(actor, source.id).text).toBe(content.text);
  expect(docs.sources.linked(owner, root.id).items).toHaveLength(1);
  expect(current.documents.delivery.generation()).toBe(generation);
});
