import { createHash, randomUUID } from 'node:crypto';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import {
  sourceLimits, type DocumentSources, type LibraryPage, type SourceList, type SourcePermissions,
  type SourceReceipt, type SourceView,
} from '../../packages/contracts/src/index.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { openStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';

const sources = '/api/v1/sources';
const uploads = '/api/v1/uploads';
const attachments = '/api/v1/attachments/';
const inventory = '/api/v1/attachment-storage';
const host = '127.0.0.1:8787';
const source = () => ({
  requestId: randomUUID(), baseVersion: 0, title: '验收报告', text: '测试机 A 首次启动',
  url: 'https://example.invalid/paper', author: '示例作者', published: '2025-01-01',
});

async function fixture(maxAttachmentBytes: number = sourceLimits.fileBytes) {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'prism-source-api-'));
  const storage = openStorage(temp.path);
  const app = buildApp({ storage, maxAttachmentBytes, localMcp: true });
  onTestFinished(async () => {
    try { await app.close(); } finally { temp.remove(); }
  });
  const auth = new OwnerAuth(storage.auth);
  const login = await auth.authenticate('setup', {
    username: 'tester', password: randomUUID(), code: auth.issueCode('setup'),
  });
  if (typeof login === 'string') throw new Error('Fixture setup failed');
  const owner = storage.auth.owner()!.id;
  const docs = new Documents(storage.documents);
  const root = docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title: 'Atlas' });
  const agents = new Agents(storage.agents);
  const { connection, apiKey } = agents.create(owner, { rootId: root.id, name: '测试读者' });
  const agent = agents.authenticate(apiKey);
  const headers = { host, origin: 'http://' + host, 'x-prism-request': 'web', cookie: 'prism_session=' + login.token };
  const read = (url: string, extra = {}) => app.inject({ url, headers: { ...headers, ...extra } });
  const write = (url: string, payload: object, extra = {}) =>
    app.inject({ url, method: 'POST', payload, headers: { ...headers, ...extra } });
  const upload = (id: string, bytes: Buffer, name: string, size = bytes.length, offset = 0) => write(
    uploads + '/' + id + '?' + new URLSearchParams({ name, size: String(size), offset: String(offset) }),
    bytes, { 'content-type': 'application/octet-stream' },
  );
  return { app, storage, dir: temp.path, root, docs, owner, connection, agent, apiKey, read, write, upload };
}

test('source and file APIs require the owner session, reject foreign objects and enforce the Web origin', async () => {
  const { read, write, apiKey, root, dir, docs } = await fixture();
  const db = new Database(join(dir, 'prism.db'));
  try {
    db.exec("INSERT INTO users(id, username, credential) VALUES ('other','other','disabled')");
  } finally {
    db.close();
  }
  const uploadId = randomUUID();
  docs.attachments.upload('other', { id: uploadId, name: 'private.txt', size: 1, offset: 0 }, Buffer.from('x'));
  const other = docs.sources.write('other', null, { ...source(), uploadIds: [uploadId] });
  const secret = docs.sources.read('other', other.id).attachments[0]!;
  const path = sources + '/' + other.id;
  for (const url of [sources, path, path + '/permissions', '/api/v1/documents/' + root.id + '/sources',
    uploads, attachments + secret.id, inventory, attachments + secret.id + '/uses']) {
    expect((await read(url, { cookie: '', authorization: 'Bearer ' + apiKey })).statusCode).toBe(401);
  }
  for (const url of [path, path + '/permissions', attachments + secret.id, attachments + randomUUID(), attachments + secret.id + '/uses']) {
    const response = await read(url);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'missing' });
  }
  expect((await read(sources)).json()).toEqual({ items: [], next: null });
  for (const group of Object.values((await read(inventory)).json())) expect(group).toEqual({ files: 0, bytes: 0 });
  expect((await write(sources, source(), { origin: 'https://other.invalid' })).statusCode).toBe(403);
  expect((await write(sources, source(), { 'x-prism-request': '' })).statusCode).toBe(403);
  expect((await write(sources, { ...source(), ownerId: 'other' })).statusCode).toBe(400);
  expect((await write(path + '/snapshots', { ...source(), baseVersion: 1 })).statusCode).toBe(404);
  const target = uploads + '/item?name=x&size=1&offset=0';
  const binary = { 'content-type': 'application/octet-stream' };
  expect((await write(target, Buffer.from('x'), { ...binary, cookie: '' })).statusCode).toBe(401);
  expect((await write(target, Buffer.from('x'), { ...binary, origin: 'null' })).statusCode).toBe(403);
});

test('only the owner can inventory local files and page through matching content by attachment ID', async () => {
  const { read, write, upload, dir } = await fixture();
  const bytes = Buffer.from('sample');
  await upload('source-file', bytes, '原文.txt');
  await upload('doc-file', bytes, '副本.txt');
  const { id } = (await write(sources, { ...source(), uploadIds: ['source-file'] })).json<SourceReceipt>();
  const file = (await read(sources + '/' + id)).json<SourceView>().attachments[0]!;
  const document = (await write('/api/v1/documents', {
    title: '引用', requestId: randomUUID(), baseVersion: 0, uploadIds: ['doc-file'],
  })).json<LibraryPage>();
  const uses = attachments + file.id + '/uses';
  for (const path of [inventory, uses]) {
    expect((await read(path, { cookie: '' })).statusCode).toBe(401);
    expect((await read(path, { origin: 'https://other.invalid' })).statusCode).toBe(403);
    expect((await read(path + '?ownerId=other')).statusCode).toBe(400);
  }
  for (const query of ['after=0', 'after=-1', 'after=01', 'after=1&after=2', 'after=9007199254740992',
    'limit=0', 'limit=1.5', 'limit=101', 'limit=1&limit=2']) {
    expect((await read(uses + '?' + query)).statusCode).toBe(400);
  }
  expect((await read(attachments + file.sha256 + '/uses')).statusCode).toBe(404);
  const empty = { files: 0, bytes: 0 };
  const active = { files: 1, bytes: bytes.length };
  const result = await read(inventory);
  expect(result.headers['cache-control']).toContain('no-store');
  expect(result.json()).toEqual({ active, trash: empty, history: empty, staging: empty, unbound: empty, missing: empty });
  const first = await read(uses + '?limit=1');
  expect(first.headers['cache-control']).toContain('no-store');
  expect(first.json()).toEqual({
    generation: expect.any(Number),
    items: [{ seq: 1, kind: 'source', targetId: id, version: 1, state: 'active', title: source().title,
      name: '原文.txt', attachmentId: file.id }], next: 1,
  });
  expect((await read(uses + '?after=1&limit=1')).json()).toEqual({
    generation: first.json().generation,
    items: [{ seq: 2, kind: 'document', targetId: document.id, version: 1, state: 'active', title: document.title,
      name: '副本.txt', attachmentId: document.attachments![0]!.id }], next: null,
  });
  writeFileSync(join(dir, 'attachments', file.sha256), 'short');
  expect((await read(inventory)).json()).toEqual({ ...result.json(), missing: active });
});

test('an inventory result is withheld when the owner signs out during a scan', async () => {
  const { storage, read, write } = await fixture();
  const original = storage.documents.inventory.scan;
  storage.documents.inventory.scan = async library => {
    const pending = original(library);
    await write('/api/v1/auth/logout', {});
    return pending;
  };
  const response = await read(inventory);
  expect(response.statusCode).toBe(401);
  expect(response.json()).toEqual({ error: 'unauthorized' });
});

test('collection deduplicates visible sources, pages results and preserves independently readable snapshots', async () => {
  const { read, write } = await fixture();
  const input = source();
  const created = await write(sources, input);
  expect(created.statusCode).toBe(201);
  const saved = created.json<SourceReceipt>();
  const path = sources + '/' + saved.id;
  expect(saved).toMatchObject({ version: 1, duplicate: false });
  expect((await write(sources, input)).json()).toEqual(saved);
  expect((await write(sources, { ...input, text: '复用标识' })).statusCode).toBe(409);
  const duplicate = await write(sources, { ...source(), url: input.url + '#page12' });
  expect(duplicate.statusCode).toBe(200);
  expect(duplicate.json()).toEqual({ ...saved, duplicate: true });
  const edit = { ...source(), baseVersion: 1, text: '只验证了首次启动' };
  const revised = await write(path + '/snapshots', edit);
  expect(revised.statusCode).toBe(201);
  expect(revised.json()).toEqual({ ...saved, version: 2 });
  expect((await write(path + '/snapshots', edit)).json()).toEqual(revised.json());
  expect((await write(path + '/snapshots', { ...edit, requestId: randomUUID() })).statusCode).toBe(409);
  expect((await read(path + '?version=1')).json()).toMatchObject({ text: input.text, version: 1, currentVersion: 2 });
  expect((await read(path)).json()).toMatchObject({ text: edit.text, version: 2, currentVersion: 2 });
  for (const query of ['version=0', 'version=-1', 'version=01', 'version=1e0', 'version=1&version=2',
    'version=9007199254740992', 'owner=other']) {
    expect((await read(path + '?' + query)).statusCode).toBe(400);
  }
  expect((await read(path + '?version=3')).statusCode).toBe(404);
  await write(sources, { ...source(), url: 'https://example.invalid/second' });
  const page = (await read(sources + '?limit=1')).json<SourceList>();
  expect(page.items).toHaveLength(1);
  expect(page.items[0]).not.toHaveProperty('text');
  expect(page.next).toBeTruthy();
  const next = (await read(sources + '?after=' + page.next)).json<SourceList>();
  expect(next.items).toHaveLength(1);
  expect(next.items[0]!.id).not.toBe(page.items[0]!.id);
  expect(next.next).toBeNull();
  const found = await read(sources + '?query=' + encodeURIComponent(edit.text));
  expect(found.json<SourceList>().items.map(item => item.id)).toEqual([saved.id]);
});

test('association and permission updates require separate decisions and check fresh base versions', async () => {
  const { read, write, root, connection, docs, agent } = await fixture();
  const { id } = (await write(sources, source())).json<SourceReceipt>();
  const path = sources + '/' + id;
  const access = path + '/permissions';
  const linked = '/api/v1/documents/' + root.id + '/sources';
  const permissions = () => read(access).then(r => r.json<SourcePermissions>());
  const initial = await permissions();
  expect(initial.items).toMatchObject([{ agentId: connection.id, effective: 'none' }]);
  const status = (await read(linked)).json<DocumentSources>();
  const attach = { requestId: randomUUID(), linked: true, sourceId: id, baseVersion: root.version,
    sourceVersion: status.sourceVersion };
  const first = await write(linked, attach);
  expect(first.json<DocumentSources>().items[0]?.id).toBe(id);
  expect((await write(linked, attach)).json()).toEqual(first.json());
  expect((await read(path)).json<SourceView>().documents).toEqual([{ id: root.id, title: root.title }]);
  expect(() => docs.sources.read(agent, id)).toThrow('missing');
  const grant = { requestId: randomUUID(), baseVersion: 1, agentId: connection.id, access: 'read',
    sourceVersion: initial.sourceVersion };
  expect((await write(access, grant)).json()).toEqual({ error: 'stale_preview' });
  const live = { ...grant, sourceVersion: (await permissions()).sourceVersion };
  expect((await write(access, { ...live, access: 'write' })).statusCode).toBe(400);
  const allowed = (await write(access, live)).json<SourcePermissions>();
  expect(allowed.items).toMatchObject([{ agentId: connection.id, effective: 'read' }]);
  expect(docs.sources.read(agent, id).title).toBe('验收报告');
  const detach = { ...attach, requestId: randomUUID(), linked: false };
  expect((await write(linked, detach)).statusCode).toBe(409);
  const detached = await write(linked, { ...detach, sourceVersion: allowed.sourceVersion });
  expect(detached.json<DocumentSources>().items).toEqual([]);
  expect((await write(linked, attach)).json()).toEqual(detached.json());
  expect(docs.sources.read(agent, id).documents).toEqual([]);
  await write(access, { ...grant, requestId: randomUUID(), sourceVersion: (await permissions()).sourceVersion, access: 'none' });
  expect(() => docs.sources.read(agent, id)).toThrow('missing');
});

test('an oversized deployment limit is capped before the first chunk and advertised consistently', async () => {
  const ceiling = 4 * 1024 ** 3;
  const { read, upload } = await fixture(ceiling + 1);
  expect((await read(uploads)).json()).toEqual({ maxBytes: ceiling, chunkBytes: sourceLimits.chunkBytes });
  const bytes = Buffer.alloc(sourceLimits.chunkBytes);
  expect((await upload('boundary', bytes, 'report.bin', ceiling + 1)).statusCode).toBe(413);
  expect((await upload('boundary', bytes, 'report.bin', ceiling)).json()).toEqual({
    id: 'boundary', offset: bytes.length, complete: false,
  });
});

test('a short chunk must leave enough capacity to finish, without consuming the ID or advancing the offset', async () => {
  const ceiling = sourceLimits.chunks * sourceLimits.chunkBytes;
  const { upload } = await fixture(ceiling);
  const full = Buffer.alloc(sourceLimits.chunkBytes);
  const short = full.subarray(1);
  const first = await upload('sized', short, 'test.bin', ceiling);
  expect(first.statusCode).toBe(413);
  expect(first.json()).toEqual({ error: 'too_large' });
  // A different declaration still gets the unused ID, and this time fits exactly.
  const size = ceiling - 1;
  expect((await upload('sized', short, 'test.bin', size)).json()).toMatchObject({ offset: short.length });
  expect((await upload('sized', short, 'test.bin', size, short.length)).statusCode).toBe(413);
  expect((await upload('sized', full, 'test.bin', size, short.length)).json()).toMatchObject({
    offset: short.length + full.length, complete: false,
  });
  expect((await upload('sized', short, 'test.bin', size)).json()).toMatchObject({ offset: short.length + full.length });
});

test('upload limits, binary content type, canonical offsets and empty files are enforced', async () => {
  const { read, upload, write } = await fixture(8);
  expect((await read(uploads)).json()).toEqual({ maxBytes: 8, chunkBytes: sourceLimits.chunkBytes });
  const binary = { 'content-type': 'application/octet-stream' };
  const target = uploads + '/input?name=x&size=1&offset=0';
  expect((await write(target, { type: 'Buffer', data: [1] })).statusCode).toBe(400);
  for (const query of ['name=x&offset=0', 'name=x&size=1&offset=00', 'size=1&name=x&offset=0.0',
    'name=x&size=1&offset=0&ownerId=me', 'name=x&name=y&size=1&offset=0', 'name=x&size=01&offset=0']) {
    expect((await write(uploads + '/input?' + query, Buffer.from('x'), binary)).statusCode).toBe(400);
  }
  for (const name of ['../escape', 'bad\\path', 'bad\r\nHeader', '..']) {
    expect((await upload(randomUUID(), Buffer.from('x'), name)).statusCode).toBe(400);
  }
  expect((await upload('over', Buffer.from('123456789'), 'file')).statusCode).toBe(413);
  const large = await write(target, Buffer.alloc(sourceLimits.chunkBytes + 1), binary);
  expect(large.statusCode).toBe(413);
  expect((await upload('empty', Buffer.alloc(0), 'empty.txt')).json()).toEqual({ id: 'empty', offset: 0, complete: true });
  const { id } = (await write(sources, { ...source(), uploadIds: ['empty'] })).json<SourceReceipt>();
  const file = (await read(sources + '/' + id)).json<SourceView>().attachments[0]!;
  const downloaded = await read(attachments + file.id);
  expect(downloaded.statusCode).toBe(200);
  expect(downloaded.headers['content-length']).toBe('0');
  expect(downloaded.rawPayload.length).toBe(0);
});

test('chunk retries bind distinct file IDs, stream binary data and reject damage before headers', async () => {
  const { read, write, upload, dir } = await fixture();
  const { chunkBytes } = sourceLimits;
  const maxBytes = 64 * 1024 * 1024;
  expect((await read(uploads)).json()).toEqual({ maxBytes, chunkBytes });
  expect((await upload('over', Buffer.from('x'), 'large', maxBytes + 1)).statusCode).toBe(413);
  expect((await upload('limit', Buffer.from('x'), 'large', maxBytes)).json()).toMatchObject({ complete: false });
  const bytes = Buffer.alloc(chunkBytes * 2 + 31);
  bytes.fill(Buffer.from([0, 1, 127, 128, 254, 255]));
  const name = "报告 (A)'*.html";
  const key = randomUUID();
  const first = await upload(key, bytes.subarray(0, chunkBytes), name, bytes.length);
  expect(first.json()).toEqual({ id: key, complete: false, offset: chunkBytes });
  expect((await upload(key, bytes.subarray(0, chunkBytes), name, bytes.length)).json()).toEqual(first.json());
  expect((await upload(key, Buffer.from('x'), name, bytes.length)).statusCode).toBe(409);
  const input = { ...source(), uploadIds: [key] };
  expect((await write(sources, input)).statusCode).toBe(404);
  for (const offset of [chunkBytes, 2 * chunkBytes]) {
    const response = await upload(key, bytes.subarray(offset, offset + chunkBytes), name, bytes.length, offset);
    expect(response.statusCode).toBe(200);
  }
  expect((await read(attachments + key)).statusCode).toBe(404);
  const { id } = (await write(sources, input)).json<SourceReceipt>();
  const path = sources + '/' + id;
  const [file] = (await read(path)).json<SourceView>().attachments;
  if (!file) throw new Error('Expected a source attachment');
  expect(file).toEqual({ id: file.id, name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') });
  const document = (await write('/api/v1/documents', {
    title: '文档', requestId: randomUUID(), baseVersion: 0, uploadIds: [key],
  })).json<LibraryPage>();
  const docFile = document.attachments?.[0];
  if (!docFile) throw new Error('Expected a document attachment');
  expect(docFile.id).not.toBe(file.id);
  expect(docFile.sha256).toBe(file.sha256);
  expect((await read(attachments + file.sha256)).statusCode).toBe(404);
  expect((await read(attachments + file.id + '?path=other')).statusCode).toBe(400);
  for (const target of [file, docFile]) {
    const response = await read(attachments + target.id);
    expect(response.statusCode).toBe(200);
    expect(response.rawPayload.equals(bytes)).toBe(true);
    expect(response.headers['content-type']).toBe('application/octet-stream');
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toContain('sandbox');
    const disposition = String(response.headers['content-disposition']);
    expect(disposition).toMatch(/^attachment; filename="attachment"; filename\*=UTF-8''/);
    expect(decodeURIComponent(disposition.split("''")[1]!)).toBe(name);
  }
  bytes[bytes.length - 1] = 13;
  writeFileSync(join(dir, 'attachments', file.sha256), bytes);
  const broken = await read(attachments + file.id);
  expect(broken.statusCode).toBe(503);
  expect(broken.headers['content-disposition']).toBeUndefined();
  expect(broken.json()).toEqual({ error: 'attachment_unavailable' });
});
