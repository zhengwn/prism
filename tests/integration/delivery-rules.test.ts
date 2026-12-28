import { createHash, randomUUID } from 'node:crypto';
import { mkdtempDisposableSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { Agents, Documents, migrateAttachments, OwnerAuth, type ObjectBackend, type StoredObject } from '../../packages/core/src/index.js';
import { backupStorage, openStorage, restoreStorage } from '../../packages/database/src/index.js';

const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const owner = 'owner';
const host = '127.0.0.1:8787';

class Backend implements ObjectBackend {
  readonly fingerprint = digest(randomUUID());
  readonly objects = new Map<string, Uint8Array>();
  readonly close = vi.fn();
  readonly get = vi.fn(async (file: StoredObject) => {
    const bytes = this.objects.get(file.sha256);
    if (!bytes) throw new Error('Missing object');
    return bytes.slice();
  });
  readonly put = vi.fn(async (file: StoredObject, bytes: Uint8Array) => {
    // Match the adapter contract: conditional creation followed by verified read-back.
    if (!this.objects.has(file.sha256)) this.objects.set(file.sha256, Uint8Array.from(bytes));
    const copy = await this.get(file);
    if (file.size !== copy.length || digest(copy) !== file.sha256) throw new Error('Read-back failed');
  });

  pauseRead() {
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const read = this.get.getMockImplementation()!;
    this.get.mockImplementationOnce(async file => {
      start();
      await ready;
      return read(file);
    });
    return { started, release };
  }
}

function fixture() {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'prism-delivery-rules-'));
  const backend = new Backend();
  const storage = openStorage(dir.path);
  const store = storage.documents;
  const docs = new Documents(store, undefined, undefined, backend);
  onTestFinished(() => {
    docs.attachments.close();
    storage.close();
    dir.remove();
  });
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const agents = new Agents(storage.agents);
  const local = (text: string) => {
    const bytes = Buffer.from(text);
    const key = randomUUID();
    docs.attachments.upload(owner, { id: key, name: '依据.bin', size: bytes.length, offset: 0 }, bytes);
    return key;
  };
  const add = (text = 'Atlas proof') => docs.write(owner, null, {
    title: '报告', requestId: randomUUID(), baseVersion: 0, uploadIds: [local(text)],
  });
  const root = add();
  const file = root.attachments![0]!;
  const reader = () => agents.create(owner, { name: 'Reviewer', rootId: root.id, access: 'write' });
  return { dir: dir.path, storage, docs, backend, delivery: store.delivery, root, file, agents, reader, local, add };
}

test('migration includes historical and duplicate objects, and cannot switch after a failed read-back', async () => {
  const { docs, root, file, local, delivery, backend, add } = fixture();
  const old = docs.write(owner, root.id, {
    requestId: randomUUID(), baseVersion: 1, title: '补充', uploadIds: [local('second object')],
  });
  const historical = old.attachments![1]!;
  docs.restore(owner, root.id, { requestId: randomUUID(), sourceVersion: 1, baseVersion: 2 });
  add();
  local('not bound');
  expect(backend.put).not.toHaveBeenCalled();
  expect(backend.get).not.toHaveBeenCalled();
  expect(delivery.files()).toHaveLength(2);
  await expect(migrateAttachments(delivery, undefined, 's3')).rejects.toThrow(/configuration/);
  const last = delivery.files()[1]!;
  backend.objects.set(last.sha256, new Uint8Array(last.size));
  await expect(migrateAttachments(delivery, backend, 's3')).rejects.toThrow('Read-back failed');
  expect(delivery.target()).toBeNull();
  expect(backend.objects.get(last.sha256)).toEqual(new Uint8Array(last.size));
  expect(digest(delivery.read(last, 0, last.size))).toBe(last.sha256);
  backend.objects.delete(last.sha256);
  expect(await migrateAttachments(delivery, backend, 's3')).toEqual({ backend: 's3', verified: 2 });
  expect([...backend.objects.keys()].sort()).toEqual([historical.sha256, file.sha256].sort());
  expect(delivery.target()).toBe(backend.fingerprint);
  expect(await migrateAttachments(delivery, backend, 'verify')).toEqual({ backend: 's3', verified: 2 });
  expect(digest((await docs.attachments.range(owner, historical.id, 0, 100)).bytes)).toBe(historical.sha256);
});

test('a file bound during a remote copy invalidates the inventory and leaves the local target in place', async () => {
  const { backend, delivery, add } = fixture();
  const wait = backend.pauseRead();
  const copying = migrateAttachments(delivery, backend, 's3');
  await wait.started;
  add('concurrently added');
  wait.release();
  await expect(copying).rejects.toThrow(/list changed/);
  expect(delivery.target()).toBeNull();
  expect(delivery.files()).toHaveLength(2);
  expect(await migrateAttachments(delivery, backend, 's3')).toEqual({ backend: 's3', verified: 2 });
});

test('configuration mismatches do not contact another backend or silently change the selected target', async () => {
  const { storage, file, backend, delivery } = fixture();
  await migrateAttachments(delivery, backend, 's3');
  const other = new Backend();
  expect(() => buildApp({ storage })).toThrow(/S3 target/);
  expect(() => buildApp({ storage, backend: other })).toThrow(/S3 target/);
  const wrong = new Documents(storage.documents, undefined, undefined, other);
  await expect(wrong.attachments.range(owner, file.id, 0, 1)).rejects.toThrow('attachment_unavailable');
  await expect(migrateAttachments(delivery, other, 'verify')).rejects.toThrow(/mismatch/);
  expect(delivery.target()).toBe(backend.fingerprint);
  expect(other.get).not.toHaveBeenCalled();
  expect(other.put).not.toHaveBeenCalled();
});

test('remote corruption falls back to verified local bytes and switching back requires every local replica', async () => {
  const { dir, backend, docs, delivery, file } = fixture();
  await migrateAttachments(delivery, backend, 's3');
  const bytes = backend.objects.get(file.sha256)!;
  backend.objects.set(file.sha256, new Uint8Array(bytes.length));
  await expect(migrateAttachments(delivery, backend, 'verify')).rejects.toThrow(/verification/);
  const fallback = await docs.attachments.range(owner, file.id, 0, file.size);
  expect(digest(fallback.bytes)).toBe(file.sha256);
  const path = join(dir, 'attachments', file.sha256);
  unlinkSync(path);
  await expect(docs.attachments.range(owner, file.id, 0, 1)).rejects.toThrow('attachment_unavailable');
  backend.objects.set(file.sha256, bytes);
  expect(digest((await docs.attachments.range(owner, file.id, 0, file.size)).bytes)).toBe(file.sha256);
  await expect(migrateAttachments(delivery, undefined, 'local')).rejects.toThrow(/unavailable/);
  expect(delivery.target()).toBe(backend.fingerprint);
  writeFileSync(path, bytes, { mode: 0o600 });
  backend.get.mockClear();
  expect(await migrateAttachments(delivery, undefined, 'local')).toEqual({ backend: 'local', verified: 1 });
  expect(digest((await docs.attachments.range(owner, file.id, 0, file.size)).bytes)).toBe(file.sha256);
  expect(backend.get).not.toHaveBeenCalled();
  expect(backend.objects.has(file.sha256)).toBe(true);
});

test('failed upload verification cannot produce document or source bindings; identical retry completes once', async () => {
  const { docs, delivery, backend, root } = fixture();
  await migrateAttachments(delivery, backend, 's3');
  backend.put.mockClear();
  backend.get.mockRejectedValueOnce(new Error('private endpoint'));
  const bytes = Buffer.from('new content');
  const input = { id: randomUUID(), name: '附件.bin', offset: 0, size: bytes.length };
  const request = { baseVersion: 1, requestId: randomUUID(), title: '已修订', uploadIds: [input.id] };
  const before = delivery.generation();
  await expect(docs.attachments.receive(owner, input, bytes)).rejects.toThrow('attachment_unavailable');
  expect(() => docs.write(owner, root.id, request)).toThrow('attachment_unavailable');
  expect(() => docs.sources.write(owner, null, { ...request, baseVersion: 0 })).toThrow('attachment_unavailable');
  expect(delivery.generation()).toBe(before);
  expect(delivery.files()).toHaveLength(1);
  expect(docs.read(owner, root.id).version).toBe(1);
  expect(docs.sources.list(owner).items).toEqual([]);
  for (let i = 0; i < 2; i++) {
    await expect(docs.attachments.receive(owner, input, bytes)).resolves.toMatchObject({ complete: true });
  }
  expect(backend.put).toHaveBeenCalledTimes(2);
  const updated = docs.write(owner, root.id, request);
  expect(updated.attachments?.[1]?.sha256).toBe(digest(bytes));
  expect(docs.write(owner, root.id, request)).toEqual(updated);
  expect(delivery.files()).toHaveLength(2);
});

test('a target change or agent revocation during an upload prevents a successful completion receipt', async () => {
  const { docs, backend, delivery, reader, agents } = fixture();
  await migrateAttachments(delivery, backend, 's3');
  const bytes = Buffer.from('new upload');
  const input = { id: randomUUID(), name: '附件.bin', offset: 0, size: bytes.length };
  const handle = reader();
  const session = agents.authenticate(handle.apiKey);
  const suspended = backend.pauseRead();
  const pending = docs.attachments.receive(session, input, bytes);
  await suspended.started;
  agents.revoke(owner, handle.connection.id);
  suspended.release();
  await expect(pending).rejects.toThrow('unauthorized');
  const wait = backend.pauseRead();
  const uploading = docs.attachments.receive(owner, input, bytes);
  await wait.started;
  delivery.switchTarget(backend.fingerprint, digest('new target'), delivery.files());
  wait.release();
  await expect(uploading).rejects.toThrow('attachment_unavailable');
  expect(delivery.files()).toHaveLength(1);
});

test.each(['logout', 'recover'])('Web %s while an upload waits for storage requires a new verified completion', async action => {
  const { storage, backend, delivery } = fixture();
  await migrateAttachments(delivery, backend, 's3');
  backend.put.mockClear();
  const app = buildApp({ storage, backend });
  onTestFinished(() => app.close());
  function session() {
    const token = randomUUID();
    storage.auth.startSession(owner, digest(token), Date.now() + 60_000, Date.now());
    return { host, cookie: 'prism_session=' + token, origin: 'http://' + host, 'x-prism-request': 'web' };
  }
  const id = randomUUID();
  const bytes = Buffer.from('new object');
  const upload = (headers: ReturnType<typeof session>) => app.inject({
    method: 'POST', url: '/api/v1/uploads/' + id + '?name=file&offset=0&size=' + bytes.length,
    headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: bytes,
  });
  const original = session();
  const pause = backend.pauseRead();
  const pending = upload(original).then(response => response);
  await pause.started;
  try {
    const payload = action === 'recover'
      ? { code: new OwnerAuth(storage.auth).issueCode('recover'), password: randomUUID() } : {};
    const result = await app.inject({ method: 'POST', url: '/api/v1/auth/' + action, headers: original, payload });
    expect(result.statusCode).toBe(200);
  } finally {
    pause.release();
  }
  const response = await pending;
  expect(response.statusCode).toBe(401);
  expect(response.json()).toEqual({ error: 'unauthorized' });
  expect((await upload(original)).statusCode).toBe(401);

  const headers = session();
  const bind = () => app.inject({
    method: 'POST', url: '/api/v1/documents', headers,
    payload: { title: 'Report', baseVersion: 0, requestId: randomUUID(), uploadIds: [id] },
  });
  expect((await bind()).json()).toEqual({ error: 'attachment_unavailable' });
  for (let retry = 0; retry < 2; retry++) {
    expect((await upload(headers)).json()).toEqual({ id, offset: bytes.length, complete: true });
  }
  expect(backend.put).toHaveBeenCalledTimes(2);
  expect((await bind()).json()).toMatchObject({ version: 1, attachments: [{ sha256: digest(bytes) }] });
});

test('cached ranges and a local fallback both check current permissions before releasing bytes', async () => {
  const { storage, docs, backend, delivery, reader, agents, file, root } = fixture();
  await migrateAttachments(delivery, backend, 's3');
  const handle = reader();
  const agent = agents.authenticate(handle.apiKey);
  backend.get.mockClear();
  expect((await docs.attachments.range(agent, file.id, 0, 1)).next).toBe(1);
  expect((await docs.attachments.range(agent, file.id, 1, 1)).next).toBe(2);
  expect(backend.get).toHaveBeenCalledOnce();
  const { tree } = storage.documents;
  const library = storage.documents.library(owner)!;
  tree.setPermission(library, root.id, handle.connection.id, 'none');
  await expect(docs.attachments.range(agent, file.id, 2, 1)).rejects.toThrow('missing');
  expect(backend.get).toHaveBeenCalledOnce();
  tree.setPermission(library, root.id, handle.connection.id, 'read');
  const wait = backend.pauseRead();
  const response = docs.attachments.range(agent, file.id, 0, 1);
  await wait.started;
  backend.objects.delete(file.sha256);
  tree.setPermission(library, root.id, handle.connection.id, 'none');
  wait.release();
  await expect(response).rejects.toThrow('missing');
});

test.each(['success', 'fallback'])('document removal stops cached and pending attachment reads on backend %s', async mode => {
  const { docs, backend, delivery, reader, agents, file, root } = fixture();
  await migrateAttachments(delivery, backend, 's3');
  const agent = agents.authenticate(reader().apiKey);
  backend.get.mockClear();
  await docs.attachments.range(agent, file.id, 0, 1);
  const wait = backend.pauseRead();
  const pending = docs.attachments.range(agent, file.id, 0, 1);
  await wait.started;
  try {
    docs.write(owner, root.id, { requestId: randomUUID(), baseVersion: 1, removeAttachmentIds: [file.id] });
    await expect(docs.attachments.range(agent, file.id, 1, 1)).rejects.toThrow('missing');
    expect(backend.get).toHaveBeenCalledTimes(2);
    if (mode === 'fallback') backend.objects.delete(file.sha256);
  } finally {
    wait.release();
  }
  await expect(pending).rejects.toThrow('missing');
  expect(digest((await docs.attachments.range(owner, file.id, 0, file.size)).bytes)).toBe(file.sha256);
  docs.restore(owner, root.id, { requestId: randomUUID(), baseVersion: 2, sourceVersion: 1 });
  expect(digest((await docs.attachments.range(agent, file.id, 0, file.size)).bytes)).toBe(file.sha256);
});

test('a Web logout or MCP revocation during remote reads does not send attachment content', async () => {
  const { storage, backend, delivery, reader, agents, file } = fixture();
  await migrateAttachments(delivery, backend, 's3');
  const app = buildApp({ storage, localMcp: true, backend });
  onTestFinished(() => app.close());
  const token = randomUUID();
  storage.auth.startSession(owner, digest(token), Date.now() + 60_000, Date.now());
  const wait = backend.pauseRead();
  const download = app.inject({ url: '/api/v1/attachments/' + file.id,
    headers: { host, cookie: 'prism_session=' + token } }).then(response => response);
  await wait.started;
  storage.auth.revoke(digest(token));
  wait.release();
  const rejected = await download;
  expect(rejected.statusCode).toBe(401);
  expect(rejected.headers['content-disposition']).toBeUndefined();
  expect(rejected.json()).toEqual({ error: 'unauthorized' });

  const handle = reader();
  const checking = backend.pauseRead();
  const rpc = app.inject({
    method: 'POST', url: '/mcp', remoteAddress: '127.0.0.1',
    headers: { host, authorization: 'Bearer ' + handle.apiKey, accept: 'application/json, text/event-stream' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'prism_read_attachment', arguments: { attachment_id: file.id, offset: 0 },
    } },
  }).then(response => response);
  await checking.started;
  agents.revoke(owner, handle.connection.id);
  checking.release();
  const response = await rpc;
  expect(response.statusCode).toBe(200);
  expect(response.body).not.toContain('base64');
  expect(response.body).toContain('unauthorized');
});

test('backup and restored instances use only retained local history even when a backend is configured', async () => {
  const { dir, storage, delivery, backend, file, root } = fixture();
  await migrateAttachments(delivery, backend, 's3');
  backend.get.mockClear();
  backend.put.mockClear();
  const destination = digest('export folder');
  delivery.commit(destination, delivery.generation(), [{ path: 'doc.md', sha256: digest('doc') }]);
  const target = join(dir, 'recovered');
  restoreStorage(backupStorage(dir), target);
  const restored = openStorage(target);
  try {
    const docs = new Documents(restored.documents, undefined, undefined, backend);
    expect(restored.documents.delivery.target()).toBeNull();
    expect(restored.documents.delivery.ledger(destination)).toBeUndefined();
    expect(docs.read(owner, root.id).attachments).toEqual([file]);
    expect(digest((await docs.attachments.range(owner, file.id, 0, file.size)).bytes)).toBe(file.sha256);
    const bytes = Buffer.from('private');
    await docs.attachments.receive(owner, { id: randomUUID(), size: bytes.length, name: 'new', offset: 0 }, bytes);
    expect(backend.get).not.toHaveBeenCalled();
    expect(backend.put).not.toHaveBeenCalled();
    expect(storage.documents.delivery.target()).toBe(backend.fingerprint);
  } finally {
    restored.close();
  }
});

test('retrying an isolated restore retains cited snapshots and published rules without reviving grants', async () => {
  const { dir, docs, delivery, backend, root, reader, local, agents } = fixture();
  const key = reader();
  const actor = agents.authenticate(key.apiKey);
  const source = docs.sources.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, title: '样本', text: '初版通过', uploadIds: [local('old proof')],
    documentId: root.id, documentVersion: 1,
  });
  const old = docs.sources.read(actor, source.id).attachments[0]!;
  const citation = { sourceId: source.id, snapshot: 1, locator: 'p1', quote: '初版通过' };
  docs.write(owner, root.id, { requestId: randomUUID(), baseVersion: 1, citation });
  docs.sources.write(owner, source.id, { requestId: randomUUID(), baseVersion: 1, title: '样本', text: '复核失败' });
  const rule = docs.skills.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, action: 'publish', agentIds: [key.connection.id],
    name: '核对', description: '检查原文', body: '对照原始样本。',
  });
  expect(docs.skills.get(actor, rule.id).body).toBe(rule.body);
  await migrateAttachments(delivery, backend, 's3');
  backend.get.mockClear();
  backend.put.mockClear();
  const snapshot = backupStorage(dir);
  const attachment = join(snapshot, 'attachments', old.sha256);
  writeFileSync(attachment, 'bad proof');
  const failed = join(dir, 'failed');
  expect(() => restoreStorage(snapshot, failed)).toThrow(/unavailable/);
  expect(() => openStorage(failed)).toThrow(/Incomplete restore/);
  writeFileSync(attachment, 'old proof');
  const destination = join(dir, 'retry');
  restoreStorage(snapshot, destination);
  const copy = openStorage(destination);
  try {
    const documents = new Documents(copy.documents, undefined, undefined, backend);
    const connections = new Agents(copy.agents);
    expect(() => connections.authenticate(key.apiKey)).toThrow('unauthorized');
    expect(documents.read(owner, root.id).citations).toEqual([citation]);
    expect(documents.sources.read(owner, source.id, 1)).toMatchObject({
      currentVersion: 2, text: citation.quote, attachments: [old],
    });
    expect(digest((await documents.attachments.range(owner, old.id, 0, old.size)).bytes)).toBe(old.sha256);
    expect(documents.skills.detail(owner, rule.id).entry).toMatchObject({ body: rule.body, agentIds: [], release: 1 });
    const query = { query: '复核失败' };
    expect((await documents.discovery.run(owner, query)).items[0]?.id).toBe(source.id);
    const fresh = connections.create(owner, { rootId: root.id, name: 'Reviewer', access: 'write' });
    const user = connections.authenticate(fresh.apiKey);
    expect(documents.read(user, root.id).citations).toBeUndefined();
    expect(documents.skills.list(user).items).toEqual([]);
    expect((await documents.discovery.run(user, query)).total).toBe(0);
    await expect(documents.attachments.range(user, old.id, 0, 1)).rejects.toThrow('missing');
    expect(backend.get).not.toHaveBeenCalled();
    expect(backend.put).not.toHaveBeenCalled();
  } finally {
    copy.close();
  }
});

test('invalid ranges avoid the backend and a lost local file during migration prevents the switch', async () => {
  const { dir, backend, delivery, file, docs } = fixture();
  await migrateAttachments(delivery, backend, 's3');
  const requests = backend.get.mock.calls.length;
  await expect(docs.attachments.range(owner, file.id, file.size + 1, 1)).rejects.toThrow('invalid');
  expect(backend.get).toHaveBeenCalledTimes(requests);
  await migrateAttachments(delivery, undefined, 'local');
  const { started, release } = backend.pauseRead();
  const moving = migrateAttachments(delivery, backend, 's3');
  await started;
  unlinkSync(join(dir, 'attachments', file.sha256));
  release();
  await expect(moving).rejects.toThrow();
  expect(delivery.target()).toBeNull();
});
