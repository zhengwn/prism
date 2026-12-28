import { createHash, randomUUID } from 'node:crypto';
import { expect, onTestFinished, test, vi } from 'vitest';
import { sourceLimits } from '../../packages/contracts/src/index.js';
import { Agents, Documents } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const owner = 'owner';
const request = (baseVersion: number) => ({ requestId: randomUUID(), baseVersion });
const fingerprint = (payload: unknown[]) => createHash('sha256').update(JSON.stringify(payload)).digest('hex');

function fixture() {
  const storage = openMemoryStorage();
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const store = storage.documents;
  const docs = new Documents(store);
  const agents = new Agents(storage.agents);
  onTestFinished(() => { docs.attachments.close(); storage.close(); });
  function upload(name: string) {
    const bytes = Buffer.from(name);
    return docs.attachments.upload(owner, { id: randomUUID(), name, size: bytes.length, offset: 0 }, bytes).id;
  }
  function citation(text: string) {
    const source = docs.sources.write(owner, null, { ...request(0), title: '资料', text });
    return { sourceId: source.id, snapshot: 1, locator: 'p.1', quote: text };
  }
  return { docs, agents, store, library: store.library(owner)!, upload, citation };
}

test('a single revision replaces the selected duplicate citation and appends files after ordered survivors', () => {
  const { docs, store, library, upload, citation } = fixture();
  const first = citation('原文');
  const middle = { ...first, locator: 'p.2' };
  const correction = citation('更正');
  const create = { ...request(0), title: '报告', uploadIds: ['A', 'B', 'C', 'D'].map(upload), citation: first };
  const original = docs.write(owner, null, create);
  const { id } = original;
  // Pin the exact schema 15 request shape, including the normalized root parent.
  expect(store.replay(library, create.requestId)?.fingerprint).toBe(fingerprint([null, { ...create, parentId: null }]));
  docs.write(owner, id, { ...request(1), citation: middle });
  const before = docs.write(owner, id, { ...request(2), citation: first });
  const [a, b, c, d] = before.attachments!;
  const edit = {
    ...request(3), removeCitation: { index: 2, expected: first }, citation: correction,
    removeAttachmentIds: [d!.id, b!.id], uploadIds: [upload('E'), upload('F')],
  };
  const saved = docs.write(owner, id, edit);
  expect(saved.citations).toEqual([first, middle, correction]);
  expect(saved.attachments).toMatchObject([a, c, { name: 'E' }, { name: 'F' }]);
  expect(docs.attachments.file(owner, b!.id)).toEqual(b);
  expect(() => docs.write(owner, id, { ...edit, requestId: randomUUID() })).toThrow('conflict');
  expect(() => docs.write(owner, id, { ...edit, removeCitation: { index: 0, expected: first } })).toThrow('request_reused');
  expect(() => docs.write(owner, id, { ...edit, removeAttachmentIds: [b!.id] })).toThrow('request_reused');
  const restored = docs.restore(owner, id, { ...request(4), sourceVersion: 3 });
  expect(restored).toMatchObject({ version: 5, attachments: original.attachments, citations: [first, middle, first] });
  expect(docs.revision(owner, id, '4')).toMatchObject(saved);
  expect(docs.revision(owner, id, '3')).toMatchObject(before);
  // Use a fresh core instance with no upload receipts left in memory.
  const restarted = new Documents(store);
  expect(restarted.write(owner, id, edit)).toEqual(saved);
  expect(restarted.write(owner, null, create)).toEqual(original);
  expect(restarted.read(owner, id)).toEqual(restored);
});

test('invalid selections and stale IDs cannot remove evidence or advance a revision', () => {
  const { docs, upload, citation } = fixture();
  const expected = citation('摘录');
  const uploadIds = [upload('A')];
  const page = docs.write(owner, null, { ...request(0), title: '报告', citation: expected, uploadIds });
  const other = docs.sources.write(owner, null, { ...request(0), title: '副本', uploadIds });
  const file = page.attachments![0]!.id;
  const foreign = docs.sources.read(owner, other.id).attachments[0]!.id;
  const remove = { ...request(1), removeAttachmentIds: [file] };
  for (const removeAttachmentIds of [[], [file, file], [file, foreign], [uploadIds[0]], [randomUUID()]]) {
    expect(() => docs.write(owner, page.id, { ...remove, removeAttachmentIds })).toThrow('invalid');
  }
  for (const removeCitation of [{ index: 1, expected }, { index: 0, expected: { ...expected, quote: '改写' } },
    { index: 0, expected: { ...expected, locator: expected.locator + ' ' } }]) {
    expect(() => docs.write(owner, page.id, { ...remove, removeCitation })).toThrow('stale_preview');
  }
  expect(() => docs.write(owner, null, { ...remove, title: '新建', baseVersion: 0 })).toThrow('invalid');
  expect(() => docs.sources.write(owner, other.id, { ...remove, title: '新版', text: '正文' })).toThrow('invalid');
  expect(docs.read(owner, page.id)).toEqual(page);
  expect(docs.write(owner, page.id, remove).attachments).toBeUndefined();
  expect(() => docs.write(owner, page.id, { ...remove, ...request(2) })).toThrow('invalid');
  expect(() => docs.restore(owner, page.id, { ...remove, ...request(2), sourceVersion: 1 })).toThrow('invalid');
});

test('the citation limit applies to the resulting revision and a replacement stays in its original slot', () => {
  const { docs, citation } = fixture();
  const item = citation('出处');
  const { id } = docs.write(owner, null, { ...request(0), title: '报告', citation: item });
  for (let base = 1; base < sourceLimits.citations; base++) docs.write(owner, id, { ...request(base), citation: item });
  const edit = { ...request(sourceLimits.citations), citation: { ...item, locator: 'p.2' } };
  expect(() => docs.write(owner, id, edit)).toThrow('too_large');
  const updated = docs.write(owner, id, { ...edit, removeCitation: { index: 1, expected: item } });
  expect(updated.citations).toHaveLength(sourceLimits.citations);
  expect(updated.citations?.slice(0, 3)).toEqual([item, edit.citation, item]);
});

test('removing the final visible citation in a child invalidates a parent permission review', () => {
  const { docs, agents, citation } = fixture();
  const root = docs.write(owner, null, { ...request(0), title: '入口' });
  const { apiKey, connection } = agents.create(owner, { rootId: root.id, name: 'Editor', access: 'write' });
  const actor = agents.authenticate(apiKey);
  const hidden = citation('私有资料');
  const visible = citation('独立授权');
  const { sourceVersion } = docs.sources.permissions(owner, visible.sourceId);
  docs.sources.grant(owner, visible.sourceId, { ...request(1), sourceVersion, agentId: connection.id, access: 'read' });
  const child = docs.write(owner, null, { ...request(0), parentId: root.id, title: '子页', citation: hidden });
  docs.write(owner, child.id, { ...request(1), citation: visible });
  docs.write(owner, child.id, { ...request(2), citation: visible });
  const share = (access: 'read' | 'none') => docs.sources.grant(owner, hidden.sourceId, {
    ...request(1), sourceVersion: docs.sources.permissions(owner, hidden.sourceId).sourceVersion,
    agentId: connection.id, access,
  });
  share('read');
  const firstView = docs.read(actor, child.id).citationView;
  share('none');
  // Revocation shifts the second identical citation into the old selection's position.
  expect(() => docs.write(actor, child.id, { ...request(3),
    removeCitation: { view: firstView, index: 1, expected: visible }, citation: { ...visible, locator: 'p.2' },
  })).toThrow('stale_preview');
  const review = docs.tree.permissions(owner, root.id);
  expect(review.items[0]?.retainedSources).toMatchObject([{ id: visible.sourceId }]);
  expect(docs.read(actor, child.id).citations).toEqual([visible, visible]);
  const removal = () => ({ index: 0, expected: visible, view: docs.read(actor, child.id).citationView });
  docs.write(actor, child.id, { ...request(3), removeCitation: removal() });
  expect(docs.read(owner, child.id).citations).toEqual([hidden, visible]);
  expect(docs.tree.permissions(owner, root.id)).toEqual(review);
  docs.write(actor, child.id, { ...request(4), removeCitation: removal() });
  expect(docs.read(owner, child.id).citations).toEqual([hidden]);
  const current = docs.tree.permissions(owner, root.id);
  expect(current.items[0]?.retainedSources).toBeUndefined();
  expect(current.baseVersion).toBe(review.baseVersion);
  expect(current.treeVersion).toBe(review.treeVersion);
  expect(current.sourceVersion).not.toBe(review.sourceVersion);
  expect(() => docs.tree.apply(owner, root.id, 'permissions', {
    ...request(review.baseVersion), treeVersion: review.treeVersion, sourceVersion: review.sourceVersion,
    agentId: connection.id, setting: 'none', syncSourceIds: [visible.sourceId],
  })).toThrow('stale_preview');
  expect(docs.sources.read(actor, visible.sourceId).text).toBe(visible.quote);
});

test('an agent retry or conflict keeps the live projection after a document attachment is replaced', () => {
  const { docs, agents, upload } = fixture();
  const secret = docs.write(owner, null, { ...request(0), title: 'Private' });
  const hidden = '#doc/' + secret.id;
  const page = docs.write(owner, null, {
    ...request(0), title: hidden, markdown: hidden, tags: [hidden], uploadIds: [upload('original')],
  });
  const actor = agents.authenticate(agents.create(owner, { name: 'Writer', rootId: page.id, access: 'write' }).apiKey);
  const replacement = docs.attachments.upload(actor, {
    id: randomUUID(), name: 'replacement', size: 1, offset: 0,
  }, Buffer.from('B'));
  const input = { ...request(1), uploadIds: [replacement.id], removeAttachmentIds: [page.attachments![0]!.id] };
  const result = docs.write(actor, page.id, input);
  const masked = { title: '#unavailable', markdown: '#unavailable', tags: ['#unavailable'] };
  expect(result).toMatchObject(masked);
  expect(docs.write(actor, page.id, input)).toEqual(result);
  expect(() => docs.write(actor, page.id, { ...input, ...request(1) })).toThrow(expect.objectContaining({
    reason: 'conflict', latest: expect.objectContaining(masked),
  }));
  docs.write(owner, page.id, { ...request(2), removeAttachmentIds: [result.attachments![0]!.id] });
  const receipt = docs.write(actor, page.id, input);
  expect(receipt).toMatchObject({ ...masked, version: 2 });
  expect(receipt.attachments).toBeUndefined();
  expect(docs.revision(owner, page.id, '2')).toMatchObject({ title: hidden, attachments: result.attachments });
});

test('file-only snapshots deduplicate by each retained set and cannot discard their only evidence', () => {
  const { docs, store, library, upload } = fixture();
  const a = upload('A');
  const b = upload('B');
  const c = upload('C');
  const content = { title: '附件资料', author: '', published: '', url: '', text: '' };
  const create = { ...request(0), ...content, uploadIds: [a, b] };
  const original = docs.sources.write(owner, null, create);
  const { id } = original;
  expect(store.tree.replay(library, create.requestId)?.fingerprint).toBe(fingerprint([
    'collect', null, 0, null, null, content, [a, b],
  ]));
  const files = docs.sources.read(owner, id).attachments;
  const replace = { ...request(1), title: content.title, removeAttachmentIds: [files[0]!.id], uploadIds: [c] };
  const saved = docs.sources.write(owner, id, replace);
  expect(saved).toEqual({ id, version: 2, duplicate: false });
  expect(() => docs.sources.write(owner, id, { ...replace, requestId: randomUUID() })).toThrow('conflict');
  expect(() => docs.sources.write(owner, id, { ...replace, removeAttachmentIds: [files[1]!.id] })).toThrow('request_reused');
  const updated = docs.sources.read(owner, id).attachments;
  expect(updated).toMatchObject([files[1], { name: 'C' }]);
  const remove = { ...request(2), title: content.title, removeAttachmentIds: [updated[1]!.id] };
  docs.sources.write(owner, id, remove);
  expect(docs.sources.read(owner, id).attachments).toEqual([files[1]]);
  const clear = { ...request(3), title: content.title, removeAttachmentIds: [files[1]!.id] };
  expect(() => docs.sources.write(owner, id, { ...clear, text: ' \t' })).toThrow('invalid');
  expect(docs.sources.read(owner, id).version).toBe(3);
  docs.sources.write(owner, id, { ...clear, text: '保留文字依据' });
  expect(docs.sources.read(owner, id).attachments).toEqual([]);
  expect(docs.sources.read(owner, id, 1).attachments).toEqual(files);
  expect(docs.sources.read(owner, id, 2).attachments).toEqual(updated);
  const collect = (uploadIds: string[]) => docs.sources.write(owner, null, { ...request(0), title: '重新收录', uploadIds });
  for (const set of [[b, a], [c, b], [b]]) {
    expect(collect(set)).toEqual({ id, version: 4, duplicate: true });
  }
  expect(collect([c]).duplicate).toBe(false);
  const restarted = new Documents(store);
  expect(restarted.sources.write(owner, null, create)).toEqual(original);
  expect(restarted.sources.write(owner, id, replace)).toEqual(saved);
  expect(restarted.sources.read(owner, id).currentVersion).toBe(4);
});

test('full documents and sources can replace files without exceeding the per-version limit', () => {
  const { docs, upload } = fixture();
  const uploadIds = Array.from({ length: sourceLimits.files }, (_, index) => upload('file-' + index));
  const page = docs.write(owner, null, { ...request(0), title: '文档', uploadIds });
  const source = docs.sources.write(owner, null, { ...request(0), title: '资料', uploadIds });
  const originals = docs.sources.read(owner, source.id).attachments;
  const update = { ...request(1), uploadIds: [upload('替换件')] };
  const snapshot = { ...update, requestId: randomUUID(), title: '资料' };
  expect(() => docs.write(owner, page.id, update)).toThrow('too_large');
  expect(() => docs.sources.write(owner, source.id, snapshot)).toThrow('too_large');
  const edited = docs.write(owner, page.id, { ...update, removeAttachmentIds: [page.attachments![0]!.id] });
  docs.sources.write(owner, source.id, { ...snapshot, removeAttachmentIds: [originals[0]!.id] });
  expect(edited.attachments).toMatchObject([...page.attachments!.slice(1), { name: '替换件' }]);
  expect(docs.sources.read(owner, source.id).attachments).toMatchObject([...originals.slice(1), { name: '替换件' }]);
});

test('late write failures roll back removals, versions and receipts together, permitting the exact same retry', () => {
  const { docs, store, library, upload, citation } = fixture();
  const uploadIds = [upload('原件')];
  const expected = citation('核对');
  const page = docs.write(owner, null, { ...request(0), title: '报告', uploadIds, citation: expected });
  const { id } = docs.sources.write(owner, null, { ...request(0), title: '原始资料', uploadIds });
  const before = docs.sources.read(owner, id);
  const edit = {
    ...request(1), uploadIds: [upload('更正')], removeAttachmentIds: [page.attachments![0]!.id],
    removeCitation: { index: 0, expected },
  };
  const snapshot = {
    ...request(1), title: before.title, uploadIds: [upload('新版')], removeAttachmentIds: [before.attachments[0]!.id],
  };
  const generation = store.delivery.generation();
  const version = store.sources.version(library);
  const cite = store.sources.cite;
  const change = vi.spyOn(store.sources, 'cite').mockImplementationOnce((...args) => {
    cite(...args);
    throw new Error('late failure');
  });
  const receipt = vi.spyOn(store.tree, 'record').mockImplementationOnce(() => { throw new Error('receipt failure'); });
  try {
    expect(() => docs.write(owner, page.id, edit)).toThrow('late failure');
    expect(() => docs.sources.write(owner, id, snapshot)).toThrow('receipt failure');
  } finally {
    change.mockRestore();
    receipt.mockRestore();
  }
  expect(store.delivery.generation()).toBe(generation);
  expect(store.sources.version(library)).toBe(version);
  expect(store.replay(library, edit.requestId)).toBeUndefined();
  expect(store.tree.replay(library, snapshot.requestId)).toBeUndefined();
  expect(docs.read(owner, page.id)).toEqual(page);
  expect(docs.sources.read(owner, id)).toEqual(before);
  const saved = docs.write(owner, page.id, edit);
  expect(saved).toMatchObject({ version: 2, attachments: [{ name: '更正' }] });
  expect(saved.citations).toBeUndefined();
  expect(docs.sources.write(owner, id, snapshot)).toEqual({ id, version: 2, duplicate: false });
  expect(docs.sources.read(owner, id).attachments).toMatchObject([{ name: '新版' }]);
});
