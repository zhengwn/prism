import { randomUUID } from 'node:crypto';
import { expect, onTestFinished, test } from 'vitest';
import type { AgentAccess, EffectiveAccess, PageSetting, SourceWrite } from '../../packages/contracts/src/index.js';
import { Agents, Documents, type AgentSession } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const owner = 'owner';

function paper(changes: Partial<SourceWrite> = {}): SourceWrite {
  return {
    title: '实证研究', url: 'https://example.invalid/paper', author: '研究组', published: '2026',
    text: '第 12 页：仅测试机 A 通过。', requestId: randomUUID(), baseVersion: 0, ...changes,
  };
}

function fixture() {
  const storage = openMemoryStorage();
  onTestFinished(() => storage.close());
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const docs = new Documents(storage.documents);
  const sources = docs.sources;
  const agents = new Agents(storage.agents);
  const add = (title: string, parentId: string | null = null) =>
    docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title, parentId });
  const ai = add('AI 编程');
  const topic = add('编程方法', ai.id);
  const indie = add('独立开发');
  function issue(name: string, access: AgentAccess, rootId = ai.id) {
    const token = agents.create(owner, { name, rootId, access });
    return { id: token.connection.id, actor: agents.authenticate(token.apiKey) };
  }
  const b = issue('B', 'read');
  const c = issue('C', 'write', indie.id);
  const from = (document: { id: string; version: number }, changes: Partial<SourceWrite> = {}) =>
    paper({ documentId: document.id, documentVersion: document.version, ...changes });
  function changePage(id: string, agentId: string, setting: PageSetting) {
    const { baseVersion, treeVersion } = docs.tree.permissions(owner, id);
    return docs.tree.apply(owner, id, 'permissions', { baseVersion, treeVersion, agentId, setting, requestId: randomUUID() });
  }
  function grant(id: string, agentId: string, access: EffectiveAccess) {
    const { baseVersion, sourceVersion } = sources.permissions(owner, id);
    return sources.grant(owner, id, { requestId: randomUUID(), baseVersion, sourceVersion, agentId, access });
  }
  function linkInput(actor: string | AgentSession, document: string, sourceId: string, linked: boolean) {
    const { baseVersion, sourceVersion } = sources.linked(actor, document);
    return { baseVersion, sourceVersion, requestId: randomUUID(), sourceId, linked };
  }
  function link(document: string, sourceId: string, linked: boolean) {
    return sources.associate(owner, document, linkInput(owner, document, sourceId, linked));
  }
  return { agents, docs, sources, ai, topic, indie, issue, b, c, from, changePage, grant, linkInput, link };
}

test('collecting copies only the initial document permissions and later associations grant neither side access', () => {
  const { sources, ai, indie, b, c, from, link, changePage, grant } = fixture();
  const first = sources.write(owner, null, from(ai));
  const { id } = first;
  expect(first).toMatchObject({ version: 1, duplicate: false });
  expect(sources.read(b.actor, id).documents).toEqual([{ id: ai.id, title: ai.title }]);
  expect(() => sources.read(c.actor, id)).toThrow('missing');
  const hidden = sources.linked(c.actor, indie.id);
  link(indie.id, id, true);
  expect(sources.linked(c.actor, indie.id)).toEqual(hidden);
  expect(sources.read(b.actor, id).documents).toEqual([{ id: ai.id, title: ai.title }]);
  expect(sources.read(owner, id).documents).toHaveLength(2);
  expect(sources.list(c.actor)).toEqual({ items: [], next: null });
  expect(() => sources.list(c.actor, { after: id })).toThrow('missing');
  changePage(ai.id, b.id, 'none');
  expect(sources.read(b.actor, id).documents).toEqual([]);
  expect(() => sources.linked(b.actor, ai.id)).toThrow('missing');
  changePage(ai.id, c.id, 'write');
  expect(() => sources.read(c.actor, id)).toThrow('missing');
  expect(sources.write(owner, null, from(indie))).toEqual({ ...first, duplicate: true });
  expect(() => sources.read(c.actor, id)).toThrow('missing');
  link(ai.id, id, false);
  link(indie.id, id, false);
  expect(sources.read(owner, id).documents).toEqual([]);
  expect(sources.read(b.actor, id).text).toBe(paper().text);
  grant(id, b.id, 'none');
  expect(() => sources.read(b.actor, id)).toThrow('missing');
  expect(sources.list(b.actor, { query: '测试机' }).items).toEqual([]);
});

test('independent and duplicate capture use only visible identities and never expose another connection’s private copy', () => {
  const { sources, ai, b, c, indie, from, link } = fixture();
  const hidden = sources.write(owner, null, paper());
  link(indie.id, hidden.id, true);
  expect(sources.linked(c.actor, indie.id).items).toEqual([]);
  expect(() => sources.read(c.actor, hidden.id)).toThrow('missing');
  const input = from(indie, { url: paper().url + '#p12' });
  const saved = sources.write(c.actor, null, input);
  expect(saved.duplicate).toBe(false);
  expect(saved.id).not.toBe(hidden.id);
  expect(sources.write(c.actor, null, input)).toEqual(saved);
  expect(() => sources.write(c.actor, null, { ...input, title: '换参数' })).toThrow('request_reused');
  expect(sources.write(c.actor, null, from(indie))).toEqual({ ...saved, duplicate: true });
  expect(sources.list(c.actor).items.map(item => item.id)).toEqual([saved.id]);
  expect(sources.list(owner).items).toHaveLength(2);
  expect(() => sources.read(b.actor, saved.id)).toThrow('missing');
  expect(() => sources.write(b.actor, null, from(ai))).toThrow('forbidden');
  expect(() => sources.write(c.actor, null, paper())).toThrow('forbidden');
  expect(() => sources.write(c.actor, null, from(ai))).toThrow('missing');
});

test('initial grants use the nearest exception and the connection ceiling, independently of subsequent moves', () => {
  const { sources, docs, issue, ai, topic, indie, b, c, from, changePage, grant } = fixture();
  const creator = issue('Creator', 'create');
  const limited = issue('Limited', 'write');
  changePage(topic.id, b.id, 'none');
  changePage(topic.id, limited.id, 'read');
  const first = sources.write(creator.actor, null, from(topic));
  const rights = sources.permissions(owner, first.id).items;
  for (const [agentId, expected] of [[creator.id, 'create'], [limited.id, 'read'], [b.id, 'none'], [c.id, 'none']]) {
    expect(rights.find(item => item.agentId === agentId)?.effective).toBe(expected);
  }
  expect(() => grant(first.id, creator.id, 'write')).toThrow('invalid');
  expect(() => sources.permissions(limited.actor, first.id)).toThrow('forbidden');
  expect(() => sources.write(creator.actor, first.id, paper({ baseVersion: 1 }))).toThrow('forbidden');
  expect(() => sources.write(limited.actor, first.id, paper({ baseVersion: 1 }))).toThrow('forbidden');
  const { baseVersion, treeVersion, previewToken } = docs.tree.preview(owner, topic.id, { parentId: indie.id });
  docs.tree.apply(owner, topic.id, 'move', {
    requestId: 'move', baseVersion, treeVersion, previewToken, parentId: indie.id, acceptExpansion: true,
  });
  expect(docs.read(c.actor, topic.id).parentId).toBe(indie.id);
  expect(sources.linked(c.actor, topic.id).items).toEqual([]);
  expect(() => sources.read(c.actor, first.id)).toThrow('missing');
  expect(sources.read(creator.actor, first.id).documents).toEqual([]);
  expect(sources.permissions(owner, first.id).items).toEqual(rights);
  expect(docs.read(owner, ai.id).version).toBe(1);
});

test('source edits retain old snapshots, reject stale changes, and recheck access before every replay', () => {
  const { sources, docs, ai, from, issue, agents, grant } = fixture();
  const writer = issue('Author', 'write');
  const create = from(ai);
  const first = sources.write(writer.actor, null, create);
  const correction = paper({ baseVersion: 1, text: '仅核对了首次启动。', url: 'https://example.invalid/revised' });
  const latest = sources.write(writer.actor, first.id, correction);
  expect(latest).toEqual({ id: first.id, version: 2, duplicate: false });
  expect(sources.write(writer.actor, null, create)).toEqual(first);
  expect(sources.write(writer.actor, first.id, correction)).toEqual(latest);
  expect(sources.write(writer.actor, null, from(ai))).toEqual({ ...latest, duplicate: true });
  expect(() => sources.write(writer.actor, first.id, { ...correction, requestId: randomUUID() })).toThrow('conflict');
  expect(sources.read(writer.actor, first.id, 1)).toMatchObject({
    version: 1, currentVersion: 2, text: create.text, collectorId: writer.id, agentName: 'Author',
  });
  expect(sources.read(writer.actor, first.id).text).toBe(correction.text);
  expect(sources.list(writer.actor, { query: '测试机' }).items).toEqual([]);
  expect(sources.list(writer.actor, { query: '首次启动' }).items).toHaveLength(1);
  grant(first.id, writer.id, 'read');
  expect(() => sources.write(writer.actor, first.id, correction)).toThrow('forbidden');
  grant(first.id, writer.id, 'none');
  expect(() => sources.write(writer.actor, null, create)).toThrow('missing');
  grant(first.id, writer.id, 'write');
  agents.revoke(owner, writer.id);
  for (const operation of [
    () => sources.read(writer.actor, first.id), () => sources.list(writer.actor), () => sources.linked(writer.actor, ai.id),
    () => sources.write(writer.actor, first.id, correction), () => sources.write(writer.actor, null, create),
  ]) expect(operation).toThrow('unauthorized');
  expect(sources.read(owner, first.id).agentName).toBe('Author');
  expect(docs.read(owner, ai.id).version).toBe(1);
});

test('permission review includes linked and cited sources, and only selected lower grants change atomically', () => {
  const { docs, sources, ai, topic, b, c, from, grant, link } = fixture();
  const linked = sources.write(owner, null, from(topic));
  const cited = sources.write(owner, null, from(topic, { url: 'https://example.invalid/cited' }));
  docs.write(owner, topic.id, {
    requestId: 'cite', baseVersion: 1, citation: { sourceId: cited.id, snapshot: 1, locator: '第 12 页' },
  });
  link(topic.id, cited.id, false);
  const unrelated = sources.write(owner, null, paper({ url: 'https://example.invalid/other' }));
  grant(unrelated.id, b.id, 'read');
  function review() {
    const current = docs.tree.permissions(owner, ai.id);
    const item = current.items.find(row => row.agentId === b.id)!;
    expect(item.retainedSources?.map(row => row.id).sort()).toEqual([linked.id, cited.id].sort());
    return {
      treeVersion: current.treeVersion, baseVersion: current.baseVersion, sourceVersion: current.sourceVersion,
      agentId: b.id, setting: 'none', requestId: randomUUID(), syncSourceIds: [linked.id],
    };
  }
  const stale = review();
  grant(linked.id, c.id, 'read');
  expect(() => docs.tree.apply(owner, ai.id, 'permissions', stale)).toThrow('stale_preview');
  const current = review();
  expect(() => docs.tree.apply(owner, ai.id, 'permissions', { ...current, syncSourceIds: [linked.id, unrelated.id] }))
    .toThrow('invalid');
  expect(sources.read(b.actor, linked.id).documents).toHaveLength(1);
  const result = docs.tree.apply(owner, ai.id, 'permissions', current);
  expect(docs.tree.apply(owner, ai.id, 'permissions', current)).toEqual(result);
  expect(() => docs.read(b.actor, topic.id)).toThrow('missing');
  expect(() => sources.read(b.actor, linked.id)).toThrow('missing');
  expect(sources.read(c.actor, linked.id).documents).toEqual([]);
  expect(sources.read(b.actor, cited.id).documents).toEqual([]);
  expect(sources.read(b.actor, unrelated.id).documents).toEqual([]);
});

test('ancestor permission reviews expire when a child gains its first citation or restores a version without one', () => {
  const { docs, sources, ai, topic, b, grant } = fixture();
  const cited = sources.write(owner, null, paper({ url: 'https://example.invalid/cited' }));
  grant(cited.id, b.id, 'read');
  function review(expected: string[]) {
    const page = docs.tree.permissions(owner, ai.id);
    const retained = page.items.find(item => item.agentId === b.id)?.retainedSources;
    expect(retained?.map(item => item.id) ?? []).toEqual(expected);
    expect(page.sourceVersion).toBeGreaterThan(0);
    return {
      baseVersion: page.baseVersion, treeVersion: page.treeVersion, sourceVersion: page.sourceVersion,
      requestId: randomUUID(), agentId: b.id, setting: 'none', syncSourceIds: expected,
    };
  }
  const initial = review([]);
  docs.write(owner, topic.id, {
    requestId: 'cite', baseVersion: 1, citation: { sourceId: cited.id, snapshot: 1, locator: '第 12 页' },
  });
  expect(() => docs.tree.apply(owner, ai.id, 'permissions', initial)).toThrow('stale_preview');
  const added = review([cited.id]);
  docs.write(owner, topic.id, { requestId: 'rename', baseVersion: 2, title: '更名' });
  expect(review([cited.id]).sourceVersion).toBe(added.sourceVersion);
  docs.restore(owner, topic.id, { requestId: 'clear', baseVersion: 3, sourceVersion: 1 });
  expect(() => docs.tree.apply(owner, ai.id, 'permissions', added)).toThrow('stale_preview');
  const removed = review([]);
  docs.restore(owner, topic.id, { requestId: 'restore', baseVersion: 4, sourceVersion: 2 });
  expect(() => docs.tree.apply(owner, ai.id, 'permissions', removed)).toThrow('stale_preview');
  expect(review([cited.id]).sourceVersion).not.toBe(removed.sourceVersion);
  expect(docs.read(b.actor, topic.id).citations?.[0]?.sourceId).toBe(cited.id);
});

test('citations retain their snapshot and locator through source updates, hidden edits and document restoration', () => {
  const { docs, sources, b, c, ai, indie, from, grant } = fixture();
  const { id } = sources.write(owner, null, from(ai));
  const citation = { sourceId: id, snapshot: 1, locator: '第 12 页', quote: '仅测试机 A 通过' };
  const input = { requestId: 'cite', baseVersion: 1, citation };
  expect(() => docs.write(c.actor, indie.id, input)).toThrow('missing');
  expect(() => docs.write(owner, indie.id, { ...input, citation: { ...citation, quote: '并未声称' } })).toThrow('invalid');
  expect(() => docs.write(owner, indie.id, { ...input, citation: { ...citation, snapshot: 2 } })).toThrow('missing');
  docs.write(owner, indie.id, input);
  docs.write(owner, indie.id, input);
  expect(docs.read(owner, indie.id).citations).toEqual([citation]);
  expect(docs.read(c.actor, indie.id).citations).toBeUndefined();
  expect(() => docs.read(b.actor, indie.id)).toThrow('missing');
  docs.write(c.actor, indie.id, { requestId: 'rename', baseVersion: 2, title: '无资料权限的改名' });
  expect(docs.revision(owner, indie.id, '3').citations).toEqual([citation]);
  sources.write(owner, id, paper({ baseVersion: 1, text: '新版已经更正。' }));
  grant(id, c.id, 'read');
  expect(docs.read(c.actor, indie.id).citations).toEqual([citation]);
  expect(sources.read(c.actor, id, 1)).toMatchObject({ currentVersion: 2, text: paper().text });
  expect(sources.read(c.actor, id).text).toBe('新版已经更正。');
  grant(id, c.id, 'none');
  docs.restore(owner, indie.id, { requestId: 'restore', baseVersion: 3, sourceVersion: 2 });
  expect(docs.read(owner, indie.id).citations).toEqual([citation]);
  expect(docs.read(c.actor, indie.id).citations).toBeUndefined();
  expect(() => sources.read(c.actor, id, 1)).toThrow('missing');
});

test('associations require both document write and source read, and stale or replayed writes do not reattach', () => {
  const { sources, b, c, ai, indie, from, grant, linkInput, link, changePage } = fixture();
  const { id } = sources.write(owner, null, from(ai));
  const denied = linkInput(b.actor, ai.id, id, false);
  expect(() => sources.associate(b.actor, ai.id, denied)).toThrow('forbidden');
  const hidden = linkInput(c.actor, indie.id, id, true);
  expect(() => sources.associate(c.actor, indie.id, hidden)).toThrow('missing');
  grant(id, c.id, 'read');
  const input = linkInput(c.actor, indie.id, id, true);
  expect(sources.associate(c.actor, indie.id, input).items).toMatchObject([{ id }]);
  const stale = linkInput(owner, indie.id, id, false);
  sources.write(owner, id, paper({ baseVersion: 1, text: '新快照' }));
  expect(() => sources.associate(owner, indie.id, stale)).toThrow('stale_preview');
  link(indie.id, id, false);
  sources.associate(c.actor, indie.id, input);
  expect(sources.linked(owner, indie.id).items).toEqual([]);
  changePage(indie.id, c.id, 'read');
  expect(() => sources.associate(c.actor, indie.id, input, 'receipt')).toThrow('forbidden');
  changePage(indie.id, c.id, 'write');
  grant(id, c.id, 'none');
  expect(() => sources.associate(c.actor, indie.id, input)).toThrow('missing');
});

test('source reads and search project document routes, and invalid input does not consume a request ID', () => {
  const { docs, sources, ai, indie, b, from } = fixture();
  const hidden = '#doc/' + indie.id;
  const input = from(ai, { title: '资料 ' + hidden, text: '[关联](' + hidden + ')' });
  for (const invalid of [
    { collectorId: 'other' }, { url: 'file:///example' }, { documentVersion: 0 },
    { url: 'https://user:pass@example.invalid/' }, { text: '\0' }, { url: '', text: '' },
  ]) expect(() => sources.write(owner, null, { ...input, ...invalid })).toThrow('invalid');
  expect(() => sources.write(owner, null, { ...input, documentVersion: 2 })).toThrow('conflict');
  const saved = sources.write(owner, null, input);
  expect(sources.read(owner, saved.id).text).toBe(input.text);
  expect(sources.list(b.actor, { query: indie.id }).items).toEqual([]);
  expect(sources.list(b.actor, { query: '关联' }).items).toHaveLength(1);
  expect(JSON.stringify(sources.read(b.actor, saved.id))).not.toContain(indie.id);
  expect(JSON.stringify(sources.linked(b.actor, ai.id))).not.toContain(indie.id);
  expect(() => docs.write(owner, null, { requestId: input.requestId, baseVersion: 0, title: '重复' })).toThrow('request_reused');
  expect(sources.list(owner).items).toHaveLength(1);
});
