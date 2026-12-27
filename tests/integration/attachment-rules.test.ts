import { randomUUID } from 'node:crypto';
import { expect, onTestFinished, test, vi } from 'vitest';
import { Agents, Documents } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const owner = 'owner';
const file = () => ({ id: randomUUID(), name: 'data.txt', offset: 0, size: 1 });
const create = () => ({ title: '报告', requestId: randomUUID(), baseVersion: 0 });

function fixture() {
  const storage = openMemoryStorage();
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const docs = new Documents(storage.documents);
  onTestFinished(() => { docs.attachments.close(); storage.close(); });
  const agents = new Agents(storage.agents);
  const parent = docs.write(owner, null, create());
  function writer() {
    const key = agents.create(owner, { name: 'writer', access: 'write', rootId: parent.id });
    return agents.authenticate(key.apiKey);
  }
  // Reuse one real object for quota tests. Binding, authorization and all
  // transactions stay real without fsyncing the same byte a thousand times.
  function repeatByte() {
    const bytes = Buffer.from('A');
    const first = docs.attachments.upload(owner, file(), bytes);
    docs.write(owner, null, { ...create(), uploadIds: [first.id] });
    const files = storage.documents.attachments;
    vi.spyOn(files, 'writeChunk').mockImplementation(() => {});
    vi.spyOn(files, 'finish').mockImplementation(() => {});
    return (actor: Parameters<typeof docs.attachments.upload>[0]) => docs.attachments.upload(actor, file(), bytes).id;
  }
  return { docs, agents, store: storage.documents, parentId: parent.id, writer, repeatByte };
}

test('bound files free staging slots, retain a bounded replay cache and keep durable write receipts', () => {
  const { docs, agents, parentId, writer, repeatByte } = fixture();
  const actor = writer();
  const upload = repeatByte();
  const batch = () => Array.from({ length: 16 }, () => upload(actor));
  const request = { ...create(), parentId, uploadIds: batch() };
  const saved = docs.write(actor, null, request);
  const first = request.uploadIds[0]!;
  for (let i = 1; i < 64; i++) {
    const input = { ...create(), uploadIds: batch() };
    if (i % 2) docs.write(actor, null, { ...input, parentId });
    else docs.sources.write(actor, null, { ...input, documentId: parentId, documentVersion: 1, text: 'Paper ' + i });
  }
  expect(docs.attachments.prepared(actor, [first])[0]?.size).toBe(1);
  const latest = upload(actor);
  docs.write(actor, null, { ...create(), parentId, uploadIds: [latest] });
  expect(() => docs.attachments.prepared(actor, [first])).toThrow('missing');
  expect(docs.write(actor, null, request)).toEqual(saved);
  expect(() => docs.attachments.prepared(owner, [latest])).toThrow('missing');
  agents.revoke(owner, actor.authorize().id);
  expect(() => docs.attachments.prepared(actor, [latest])).toThrow('unauthorized');
  expect(upload(owner)).toBeTruthy();
});

test('a failed transaction keeps pending uploads reserved and connections cannot exhaust owner capacity', () => {
  const { docs, store, parentId, writer, repeatByte } = fixture();
  const actor = writer();
  const upload = repeatByte();
  const ids = Array.from({ length: 128 }, () => upload(actor));
  expect(() => upload(actor)).toThrow('limited');
  const request = { ...create(), parentId, uploadIds: ids.slice(0, 1) };
  const fail = vi.spyOn(store.sources, 'cite').mockImplementationOnce(() => { throw new Error('late failure'); });
  try {
    expect(() => docs.write(actor, null, request)).toThrow('late failure');
    expect(() => upload(actor)).toThrow('limited');
  } finally {
    fail.mockRestore();
  }
  expect(docs.write(actor, null, request).attachments).toHaveLength(1);
  expect(upload(actor)).toBeTruthy();
  for (const amount of [128, 128, 64]) {
    const other = writer();
    for (let i = 0; i < amount; i++) upload(other);
  }
  expect(() => upload(writer())).toThrow('limited');
  for (let i = 0; i < 64; i++) upload(owner);
  expect(() => upload(owner)).toThrow('limited');
});

test('a visible duplicate also releases its staging slot and permits reuse of the uploaded file', () => {
  const { docs, parentId, writer, repeatByte } = fixture();
  const actor = writer();
  const upload = repeatByte();
  const collect = (id: string) => docs.sources.write(actor, null, {
    ...create(), documentId: parentId, documentVersion: 1, uploadIds: [id],
  });
  const first = collect(upload(actor));
  const id = upload(actor);
  expect(collect(id)).toEqual({ ...first, duplicate: true });
  for (let i = 0; i < 128; i++) upload(actor);
  expect(docs.write(actor, null, { ...create(), parentId, uploadIds: [id] }).attachments).toHaveLength(1);
});

test('completed uploads support exact chunk retries, cross-object reuse and idle expiry', () => {
  const { docs, writer } = fixture();
  const input = { ...file(), size: 3 };
  const first = Buffer.from('ab');
  const last = Buffer.from('c');
  docs.attachments.upload(owner, input, first);
  const end = { ...input, offset: 2 };
  const done = docs.attachments.upload(owner, end, last);
  const request = { ...create(), uploadIds: [input.id] };
  const page = docs.write(owner, null, request);
  expect(docs.attachments.upload(owner, input, first)).toEqual(done);
  expect(docs.attachments.upload(owner, end, last)).toEqual(done);
  expect(() => docs.attachments.upload(owner, input, Buffer.from('xy'))).toThrow('request_reused');
  expect(() => docs.attachments.upload(owner, input, Buffer.from('a'))).toThrow('request_reused');
  expect(() => docs.attachments.upload(writer(), end, last)).toThrow('missing');
  const source = docs.sources.write(owner, null, { ...create(), uploadIds: [input.id] });
  const copy = docs.sources.read(owner, source.id).attachments[0]!;
  expect(copy.id).not.toBe(page.attachments![0]!.id);
  expect(copy.sha256).toBe(page.attachments![0]!.sha256);
  const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600_000);
  try {
    expect(() => docs.attachments.upload(owner, end, last)).toThrow('missing');
    expect(() => docs.attachments.prepared(owner, [input.id])).toThrow('missing');
    expect(docs.write(owner, null, request)).toEqual(page);
  } finally {
    time.mockRestore();
  }
});
