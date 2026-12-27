import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { Attachment } from '../../packages/contracts/src/index.js';
import { documentStore } from '../../packages/database/src/documents.js';
import { backupStorage, openMemoryStorage, openStorage, restoreStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';

const unavailable = /^Attachment storage unavailable\.$/;
const info = (bytes: Uint8Array): Attachment => ({
  id: randomUUID(), name: '测试数据.bin', size: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
});

function fixture() {
  const temp = fs.mkdtempDisposableSync(join(tmpdir(), 'prism-files-'));
  const dir = temp.path;
  const storage = openStorage(dir);
  const db = new Database(join(dir, 'prism.db'));
  db.exec('PRAGMA foreign_keys=ON');
  onTestFinished(() => {
    db.close();
    storage.close();
    temp.remove();
  });
  const owner = randomUUID();
  storage.auth.createOwner(owner, 'owner', 'disabled');
  const docs = storage.documents;
  const files = docs.attachments;
  const library = docs.library(owner)!;
  // The two object kinds can have the same ID but must never share grants.
  const id = randomUUID();
  function document(version: number, additions: Attachment[], restore?: number) {
    docs.transaction(() => {
      docs.append(library, {
        id, version, title: 'Atlas', parentId: null, markdown: '', authorId: owner, createdAt: 0, updatedAt: version,
      }, randomUUID(), 'synthetic', owner, null);
      if (restore) docs.recordRestore(library, id, version, restore, '更正');
      docs.references.index(library, id, version, restore);
      files.bind(library, 'document', id, version, restore ?? (version === 1 ? null : version - 1), additions);
    });
  }
  function snapshot(version: number, additions: Attachment[]) {
    docs.transaction(() => {
      docs.sources.append(library, {
        id, version, title: '论文', url: '', author: '', published: '', text: '手稿',
        hasText: true, collectedAt: version, collectorId: owner,
      }, 'synthetic', owner, null);
      files.bind(library, 'source', id, version, version === 1 ? null : version - 1, additions);
    });
  }
  function upload(bytes: Uint8Array) {
    const file = info(bytes);
    const key = randomUUID();
    files.writeChunk(key, 0, bytes);
    files.finish(key, file.size, file.sha256);
    return file;
  }
  return { dir, db, docs, files, library, id, document, snapshot, upload, root: join(dir, 'attachments') };
}

test('chunks append at the exact offset and partial writes roll back before retry', () => {
  const { files, root } = fixture();
  const key = randomUUID();
  const bytes = Buffer.from('abcdef');
  const file = info(bytes);
  files.writeChunk(key, 0, bytes.subarray(0, 3));
  expect(() => files.writeChunk(key, 0, bytes)).toThrow(unavailable);
  expect(() => files.writeChunk(key, 4, bytes)).toThrow(unavailable);
  const write = fs.writeSync;
  const fault = vi.spyOn(fs, 'writeSync').mockImplementationOnce(fd => write(fd, Buffer.from('x'), 0, 1, 3))
    .mockImplementationOnce(() => { throw new Error('private path'); });
  try {
    expect(() => files.writeChunk(key, 3, bytes.subarray(3))).toThrow(unavailable);
  } finally {
    fault.mockRestore();
  }
  expect(fs.readFileSync(join(root, '.upload-' + key), 'utf8')).toBe('abc');
  files.writeChunk(key, 3, bytes.subarray(3));
  expect(() => files.finish(key, bytes.length + 1, file.sha256)).toThrow(unavailable);
  expect(() => files.finish(key, bytes.length, '0'.repeat(64))).toThrow(unavailable);
  expect(() => files.read(file, 0, 1)).toThrow(unavailable);
  files.finish(key, bytes.length, file.sha256);
  files.discard(key);
  expect(fs.readdirSync(root)).toEqual([file.sha256]);
  expect(Buffer.from(files.read(file, 1, 4)).toString()).toBe('bcde');
  expect(files.read(file, bytes.length, 0)).toHaveLength(0);
  for (const [offset, length] of [[-1, 1], [0, -1], [0.5, 2], [5, 2], [7, 0]] as const) {
    expect(() => files.read(file, offset, length)).toThrow(unavailable);
  }
});

test('publication never overwrites a damaged object and reads verify content outside the requested range', () => {
  const { files, root, upload } = fixture();
  const bytes = Buffer.alloc(180000, 33);
  const file = upload(bytes);
  const path = join(root, file.sha256);
  expect(fs.statSync(path).mode & 0o777).toBe(0o600);
  expect(files.read(file, 0, 1)[0]).toBe(33);
  const changed = Buffer.from(bytes);
  changed[changed.length - 1] = 44;
  fs.writeFileSync(path, changed);
  expect(() => files.read(file, 0, 1)).toThrow(unavailable);
  const key = randomUUID();
  files.writeChunk(key, 0, bytes);
  expect(() => files.finish(key, bytes.length, file.sha256)).toThrow(unavailable);
  files.discard(key);
  expect(fs.readFileSync(path).at(-1)).toBe(44);
  fs.unlinkSync(path);
  expect(() => files.read(file, 0, 1)).toThrow(unavailable);
});

test('a retry after interrupted publication repairs only the verified orphaned upload link', () => {
  const { dir, root, files, document } = fixture();
  const bytes = Buffer.from('interrupted publication');
  const file = info(bytes);
  const key = randomUUID();
  const stage = join(root, '.upload-' + key);
  const path = join(root, file.sha256);
  files.writeChunk(key, 0, bytes);
  const crash = vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => { throw new Error('interrupted'); });
  try {
    expect(() => files.finish(key, bytes.length, file.sha256)).toThrow(unavailable);
  } finally {
    crash.mockRestore();
  }
  expect(fs.statSync(path).nlink).toBe(2);
  expect(fs.statSync(stage).ino).toBe(fs.statSync(path).ino);
  expect(() => files.read(file, 0, 1)).toThrow(unavailable);

  const restarted = openStorage(dir);
  try {
    const retry = randomUUID();
    restarted.documents.attachments.writeChunk(retry, 0, bytes);
    restarted.documents.attachments.finish(retry, bytes.length, file.sha256);
    expect(fs.readdirSync(root)).toEqual([file.sha256]);
    expect(Buffer.from(restarted.documents.attachments.read(file, 0, bytes.length))).toEqual(bytes);
    document(1, [file]);
  } finally {
    restarted.close();
  }
});

test('retry leaves unknown, damaged, excessive or already committed links untouched', () => {
  const { root, files, upload, document } = fixture();
  const bytes = Buffer.from('original');
  const file = upload(bytes);
  const path = join(root, file.sha256);
  const privateName = join(root, '.upload-' + randomUUID());
  const unknown = join(root, '.upload-unrecognized');
  function reject() {
    const key = randomUUID();
    files.writeChunk(key, 0, bytes);
    expect(() => files.finish(key, file.size, file.sha256)).toThrow(unavailable);
    files.discard(key);
  }
  fs.linkSync(path, unknown);
  reject();
  expect(fs.existsSync(unknown)).toBe(true);
  fs.linkSync(path, privateName);
  reject();
  expect(fs.statSync(privateName).nlink).toBe(3);
  fs.unlinkSync(unknown);
  fs.writeFileSync(path, 'tampered');
  reject();
  expect(fs.readFileSync(privateName, 'utf8')).toBe('tampered');
  fs.writeFileSync(path, bytes);
  fs.unlinkSync(privateName);
  document(1, [file]);
  fs.linkSync(path, privateName);
  reject();
  expect(fs.statSync(privateName).nlink).toBe(2);
  expect(() => files.read(file, 0, 1)).toThrow(unavailable);
});

test('invalid keys, symlinks and hard links cannot write outside staging or alias published files', () => {
  const { files, root, upload, dir } = fixture();
  const bytes = Buffer.from('test');
  const file = upload(bytes);
  const path = join(root, file.sha256);
  const outside = join(dir, 'marker');
  fs.writeFileSync(outside, bytes);
  for (const key of ['../marker', '/absolute', '', 'bad\0key']) {
    expect(() => files.writeChunk(key, 0, bytes)).toThrow(unavailable);
    expect(() => files.discard(key)).toThrow(unavailable);
    expect(() => files.read({ ...file, sha256: key }, 0, 1)).toThrow(unavailable);
  }
  expect(() => files.discard(file.sha256)).toThrow(unavailable);
  const key = randomUUID();
  const stage = join(root, '.upload-' + key);
  fs.symlinkSync(outside, stage);
  expect(() => files.writeChunk(key, 4, bytes)).toThrow(unavailable);
  expect(() => files.finish(key, bytes.length, file.sha256)).toThrow(unavailable);
  fs.unlinkSync(stage);
  fs.linkSync(path, stage);
  expect(() => files.writeChunk(key, 4, bytes)).toThrow(unavailable);
  fs.unlinkSync(stage);
  expect(fs.statSync(path).size).toBe(4);
  fs.unlinkSync(path);
  fs.symlinkSync(outside, path);
  expect(() => files.read(file, 0, 1)).toThrow(unavailable);
  expect(() => upload(bytes)).toThrow(unavailable);
  fs.renameSync(root, join(dir, 'original'));
  fs.symlinkSync(dir, root);
  expect(() => files.writeChunk(randomUUID(), 0, bytes)).toThrow(unavailable);
  expect(fs.readFileSync(outside).equals(bytes)).toBe(true);
});

test('deduplication shares bytes without merging document and source identities or revision histories', () => {
  const { db, root, document, snapshot, files, upload, library, id } = fixture();
  const first = upload(Buffer.from('共同原件'));
  const copy = upload(Buffer.from('共同原件'));
  const later = upload(Buffer.from('补充'));
  expect(fs.readdirSync(root).sort()).toEqual([first.sha256, later.sha256].sort());
  expect(copy.id).not.toBe(first.id);
  document(1, [first]);
  snapshot(1, [copy]);
  document(2, [later]);
  document(3, [], 1);
  document(4, []);
  snapshot(2, []);
  expect(files.list(library, 'document', id, 2)).toEqual([first, later]);
  expect(files.list(library, 'document', id, 3)).toEqual([first]);
  expect(files.list(library, 'document', id, 4)).toEqual([first]);
  expect(files.list(library, 'source', id, 2)).toEqual([copy]);
  expect(files.get(library, copy.id)).toEqual({ kind: 'source', targetId: id, version: 1, file: copy });
  expect(files.get(library, later.id)).toEqual({ kind: 'document', targetId: id, version: 2, file: later });
  expect(files.get('other', first.id)).toBeUndefined();
  expect(files.list('other', 'source', id, 1)).toEqual([]);
  const insert = db.prepare(`INSERT INTO attachment_bindings(library_id,kind,target_id,version,attachment_id)
    VALUES(?,?,?,?,?)`);
  expect(() => insert.run(library, 'source', id, 1, first.id)).toThrow(/FOREIGN KEY/);
  expect(() => insert.run(library, 'document', id, 1, copy.id)).toThrow(/FOREIGN KEY/);
  expect(() => insert.run(library, 'document', id, 99, first.id)).toThrow(/FOREIGN KEY/);
  expect(() => insert.run('other', 'document', id, 1, first.id)).toThrow(/FOREIGN KEY/);
});

test('an attachment binding failure rolls back the head, new file metadata and inherited records', () => {
  const { document, docs, files, library, id, upload } = fixture();
  const first = upload(Buffer.from('initial'));
  const second = upload(Buffer.from('later'));
  document(1, [first]);
  expect(() => document(2, [second, first])).toThrow();
  expect(docs.read(library, id)?.version).toBe(1);
  expect(files.get(library, second.id)).toBeUndefined();
  expect(files.list(library, 'document', id, 2)).toEqual([]);
  expect(() => document(2, [info(Buffer.from('missing'))])).toThrow(unavailable);
  document(2, [second]);
  expect(files.list(library, 'document', id, 2)).toEqual([first, second]);
});

test('the verified backup copies only referenced objects, including old revisions and zero-byte files', () => {
  const { dir, document, snapshot, files, upload, root, library, id } = fixture();
  const first = upload(Buffer.alloc(0));
  const later = upload(Buffer.alloc(150000, 19));
  const copy = upload(Buffer.alloc(0));
  document(1, [first]);
  document(2, [later]);
  document(3, [], 1);
  snapshot(1, [copy]);
  upload(Buffer.from('unbound'));
  files.writeChunk(randomUUID(), 0, Buffer.from('in progress'));
  const folder = backupStorage(dir);
  const archived = join(folder, 'attachments');
  expect(fs.readdirSync(archived).sort()).toEqual([first.sha256, later.sha256].sort());
  fs.unlinkSync(join(root, later.sha256));
  expect(() => backupStorage(dir)).toThrow(unavailable);
  const target = join(dir, 'recovered');
  restoreStorage(folder, target);
  const restored = openStorage(target);
  try {
    const saved = restored.documents.attachments;
    expect(saved.list(library, 'document', id, 2)).toEqual([first, later]);
    expect(saved.list(library, 'document', id, 3)).toEqual([first]);
    expect(saved.list(library, 'source', id, 1)).toEqual([copy]);
    expect(saved.read(first, 0, 0)).toHaveLength(0);
    expect(saved.read(later, 149999, 1)[0]).toBe(19);
    fs.writeFileSync(join(archived, later.sha256), Buffer.alloc(150000, 22));
    expect(saved.read(later, 149999, 1)[0]).toBe(19);
  } finally {
    restored.close();
  }
  const failed = join(dir, 'damaged');
  expect(() => restoreStorage(folder, failed)).toThrow(unavailable);
  expect(fs.existsSync(join(failed, 'prism.db'))).toBe(false);
  expect(() => openStorage(failed)).toThrow(/Incomplete restore/);
  fs.unlinkSync(join(archived, later.sha256));
  fs.symlinkSync(join(target, 'attachments', later.sha256), join(archived, later.sha256));
  expect(() => restoreStorage(folder, join(dir, 'linked'))).toThrow(unavailable);
});

test('a valid foreign key alone is not enough to preserve an inherited attachment set', () => {
  const { dir, db, document, snapshot, upload, library, id } = fixture();
  const file = upload(Buffer.from('original'));
  document(1, [file]);
  document(2, []);
  snapshot(1, [upload(Buffer.from('source'))]);
  snapshot(2, []);
  db.prepare('DELETE FROM attachment_bindings WHERE library_id=? AND target_id=? AND version=2').run(library, id);
  expect(db.prepare('PRAGMA foreign_key_check').get()).toBeUndefined();
  expect(() => backupStorage(dir)).toThrow(/attachment history/);
});

test('memory instances clean up their own staging area without touching other instances', () => {
  const first = openMemoryStorage();
  const second = openMemoryStorage();
  const bytes = Buffer.from('separate');
  const file = info(bytes);
  const key = randomUUID();
  const opened = vi.spyOn(fs, 'openSync');
  try {
    first.documents.attachments.writeChunk(key, 0, bytes);
    const stage = opened.mock.calls.find(([path]) => String(path).endsWith('.upload-' + key))?.[0];
    if (!stage) throw new Error('Missing temporary file');
    const parent = dirname(dirname(String(stage)));
    second.documents.attachments.writeChunk(key, 0, bytes);
    first.close();
    expect(fs.existsSync(parent)).toBe(false);
    second.documents.attachments.finish(key, file.size, file.sha256);
    expect(second.documents.attachments.read(file, 0, 1)[0]).toBe(bytes[0]);
  } finally {
    opened.mockRestore();
    first.close();
    second.close();
  }
});

test('constructing a database-only store cannot fall back to a working-directory file store', () => {
  const { db } = fixture();
  const store = documentStore(db);
  expect(() => store.attachments.writeChunk(randomUUID(), 0, Buffer.from('example'))).toThrow(unavailable);
});
