import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { Attachment } from '../../packages/contracts/src/index.js';
import { documentStore } from '../../packages/database/src/documents.js';
import { backupStorage, openMemoryStorage, openStorage, restoreStorage, upgradeStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { schemaFifteen } from './storage-schema.js';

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
  function close() {
    if (db.isOpen) db.close();
    storage.close();
  }
  onTestFinished(() => {
    close();
    temp.remove();
  });
  const owner = randomUUID();
  storage.auth.createOwner(owner, 'owner', 'disabled');
  const docs = storage.documents;
  const files = docs.attachments;
  const library = docs.library(owner)!;
  // The two object kinds can have the same ID but must never share grants.
  const id = randomUUID();
  function document(version: number, additions: Attachment[], options: { restore?: number; removedIds?: string[] } = {}) {
    const { restore, removedIds } = options;
    docs.transaction(() => {
      docs.append(library, {
        id, version, title: 'Atlas', parentId: null, markdown: '', authorId: owner, createdAt: 0, updatedAt: version,
      }, randomUUID(), 'synthetic', owner, null);
      if (restore) docs.recordRestore(library, id, version, restore, '更正');
      docs.references.index(library, id, version, restore);
      files.bind(library, 'document', id, version, restore ?? (version === 1 ? null : version - 1), additions, removedIds);
    });
  }
  function snapshot(version: number, additions: Attachment[], removedIds: string[] = [], text = '手稿') {
    docs.transaction(() => {
      docs.sources.append(library, {
        id, version, title: '论文', url: '', author: '', published: '', text,
        hasText: Boolean(text), collectedAt: version, collectorId: owner,
      }, 'synthetic', owner, null);
      files.bind(library, 'source', id, version, version === 1 ? null : version - 1, additions, removedIds);
    });
  }
  function upload(bytes: Uint8Array) {
    const file = info(bytes);
    const key = randomUUID();
    files.writeChunk(key, 0, bytes);
    files.finish(key, file.size, file.sha256);
    return file;
  }
  return { dir, db, close, docs, files, library, id, document, snapshot, upload, root: join(dir, 'attachments') };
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
  document(3, [], { restore: 1 });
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

test('replacement appends after retained files and restores reproduce the selected set in order', () => {
  const { dir, files, library, id, document, snapshot, upload } = fixture();
  const first = upload(Buffer.from('first'));
  const old = upload(Buffer.from('removed'));
  const last = upload(Buffer.from('last'));
  const replacement = upload(Buffer.from('new'));
  const copy = upload(Buffer.from('removed'));
  const original = [first, old, last];
  const updated = [first, last, replacement];
  document(1, original);
  snapshot(1, [copy]);
  document(2, [replacement], { removedIds: [old.id] });
  expect(files.list(library, 'document', id, 2)).toEqual(updated);
  expect(files.list(library, 'source', id, 1)).toEqual([copy]);
  document(3, [], { removedIds: [replacement.id, first.id] });
  document(4, [], { restore: 1 });
  document(5, [], { restore: 2 });
  document(6, [], { removedIds: updated.map(file => file.id) });
  snapshot(2, [], [copy.id]);
  snapshot(3, []);

  const target = join(dir, 'recovered');
  restoreStorage(backupStorage(dir), target);
  const restored = openStorage(target);
  try {
    const saved = restored.documents.attachments;
    [original, updated, [last], original, updated, []].forEach((set, index) => {
      expect(saved.list(library, 'document', id, index + 1)).toEqual(set);
    });
    expect(saved.list(library, 'source', id, 1)).toEqual([copy]);
    expect(saved.list(library, 'source', id, 2)).toEqual([]);
    expect(saved.list(library, 'source', id, 3)).toEqual([]);
    expect(saved.get(library, old.id)?.version).toBe(1);
    expect(Buffer.from(saved.read(old, 0, old.size)).toString()).toBe('removed');
    expect(Buffer.from(saved.read(replacement, 0, replacement.size)).toString()).toBe('new');
  } finally {
    restored.close();
  }
});

test('only bindings on this target’s preceding version can be removed, never during a restore', () => {
  const { db, docs, files, library, id, document, snapshot, upload } = fixture();
  const file = upload(Buffer.from('document'));
  const copy = upload(Buffer.from('source'));
  expect(() => document(1, [], { removedIds: [file.id] })).toThrow();
  document(1, [file]);
  snapshot(1, [copy]);
  expect(() => document(2, [], { removedIds: [copy.id] })).toThrow(/FOREIGN KEY/);
  expect(() => snapshot(2, [], [file.id])).toThrow(/FOREIGN KEY/);
  expect(() => document(2, [], { removedIds: [file.id, file.id] })).toThrow(/UNIQUE/);
  expect(() => document(2, [], { restore: 1, removedIds: [file.id] })).toThrow(/attachment source/);
  expect(() => document(2, [upload(Buffer.from('unexpected'))], { restore: 1 })).toThrow(/attachment source/);
  expect(() => document(2, [info(Buffer.from('unpublished'))], { removedIds: [file.id] })).toThrow(unavailable);
  expect(db.prepare('SELECT 1 FROM attachment_removals').get()).toBeUndefined();
  expect(docs.read(library, id)?.version).toBe(1);
  expect(files.list(library, 'document', id, 1)).toEqual([file]);
  document(2, [], { removedIds: [file.id] });
  snapshot(2, [], [copy.id]);
  expect(() => document(3, [], { removedIds: [file.id] })).toThrow(/FOREIGN KEY/);
  expect(() => snapshot(3, [], [copy.id])).toThrow(/FOREIGN KEY/);
  expect(() => files.bind(library, 'document', id, 3, 1, [], [file.id])).toThrow(/attachment source/);
  expect(() => files.bind(library, 'source', id, 3, 1, [], [copy.id])).toThrow(/attachment source/);
  document(3, [], { restore: 1 });
  expect(files.list(library, 'document', id, 3)).toEqual([file]);
});

test('the verified backup copies only referenced objects, including old revisions and zero-byte files', () => {
  const { dir, document, snapshot, files, upload, root, library, id } = fixture();
  const first = upload(Buffer.alloc(0));
  const later = upload(Buffer.alloc(150000, 19));
  const copy = upload(Buffer.alloc(0));
  document(1, [first]);
  document(2, [later]);
  document(3, [], { restore: 1 });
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

test('a recorded removal cannot leave even an older source snapshot without any evidence', () => {
  const { dir, db, snapshot, upload } = fixture();
  const file = upload(Buffer.from('original'));
  snapshot(1, [file], [], '');
  snapshot(2, [], [], '\t\n\r\u00a0\u2007\u3000\ufeff');
  snapshot(3, [], [file.id], '手稿');
  const folder = backupStorage(dir);
  // Move the valid removal one snapshot earlier. Every ID still balances, but v2 is now empty.
  function corrupt(database: Database) {
    database.exec('UPDATE attachment_removals SET version=2; DELETE FROM attachment_bindings WHERE version=2');
    expect(database.prepare('PRAGMA foreign_key_check').get()).toBeUndefined();
  }
  corrupt(db);
  expect(() => backupStorage(dir)).toThrow(/attachment history/);
  const path = join(folder, 'snapshot.sqlite');
  const copy = new Database(path);
  try {
    corrupt(copy);
  } finally {
    copy.close();
  }
  fs.writeFileSync(join(folder, 'sha256'), createHash('sha256').update(fs.readFileSync(path)).digest('hex') + '\n');
  const target = join(dir, 'damaged');
  expect(() => restoreStorage(folder, target)).toThrow(/attachment history/);
  expect(fs.existsSync(join(target, 'prism.db'))).toBe(false);
});

test('backup checks the order of survivors, replacements and restored attachments', () => {
  const { dir, db, document, snapshot, upload } = fixture();
  const first = upload(Buffer.from('A'));
  const second = upload(Buffer.from('B'));
  const last = upload(Buffer.from('C'));
  document(1, [first, second, last]);
  document(2, [upload(Buffer.from('D'))], { removedIds: [second.id] });
  document(3, [], { restore: 1 });
  const old = upload(Buffer.from('original'));
  snapshot(1, [old, upload(Buffer.from('extra'))]);
  snapshot(2, [upload(Buffer.from('replacement'))], [old.id]);
  const reorder = db.prepare(`UPDATE attachment_bindings SET seq=seq+100
    WHERE seq=(SELECT min(seq) FROM attachment_bindings WHERE kind=? AND version=?)`);
  for (const [kind, version] of [['document', 2], ['document', 3], ['source', 2]] as const) {
    reorder.run(kind, version);
    expect(db.prepare('PRAGMA foreign_key_check').get()).toBeUndefined();
    expect(() => backupStorage(dir)).toThrow(/attachment history/);
    db.exec('UPDATE attachment_bindings SET seq=seq-100 WHERE seq>100');
  }
  expect(backupStorage(dir)).toBeTruthy();
});

test('backup rejects a nonpageable binding sequence or overfull version even when the IDs balance', () => {
  const { dir, db, document, upload } = fixture();
  document(1, Array.from({ length: 16 }, () => upload(Buffer.from('same'))));
  expect(backupStorage(dir)).toBeTruthy();
  db.exec('UPDATE attachment_bindings SET seq=0 WHERE seq=1');
  expect(() => backupStorage(dir)).toThrow(/attachment history/);
  db.exec('UPDATE attachment_bindings SET seq=1 WHERE seq=0');
  db.exec('UPDATE attachment_bindings SET seq=9007199254740992 WHERE seq=16');
  expect(() => backupStorage(dir)).toThrow(/attachment history/);
  db.exec('UPDATE attachment_bindings SET seq=16 WHERE seq=9007199254740992');
  document(2, [upload(Buffer.from('extra'))]);
  expect(() => backupStorage(dir)).toThrow(/attachment history/);
});

test('backup rejects extra removals and any removal that changes a restored set', () => {
  const { dir, db, document, upload, library, id } = fixture();
  const file = upload(Buffer.from('retained'));
  document(1, [file]);
  document(2, []);
  document(3, [], { restore: 1 });
  const remove = db.prepare(`INSERT INTO attachment_removals(library_id,kind,target_id,version,attachment_id)
    VALUES(?, 'document', ?, ?, ?)`);
  expect(() => remove.run(library, id, 4, file.id)).toThrow(/FOREIGN KEY/);
  expect(() => remove.run(library, 'other', 2, file.id)).toThrow(/FOREIGN KEY/);
  expect(() => remove.run('other', id, 2, file.id)).toThrow(/FOREIGN KEY/);
  remove.run(library, id, 2, file.id);
  expect(() => backupStorage(dir)).toThrow(/attachment history/);
  db.exec('UPDATE attachment_removals SET version=3; DELETE FROM attachment_bindings WHERE version=3');
  expect(db.prepare('PRAGMA foreign_key_check').get()).toBeUndefined();
  expect(() => backupStorage(dir)).toThrow(/attachment history/);
});

test('a misplaced removal in a checksummed snapshot prevents publication of the restored database', () => {
  const { dir, snapshot, upload } = fixture();
  const file = upload(Buffer.from('original'));
  snapshot(1, [file]);
  snapshot(2, []);
  snapshot(3, [], [file.id]);
  const folder = backupStorage(dir);
  const path = join(folder, 'snapshot.sqlite');
  const db = new Database(path);
  try {
    db.exec('UPDATE attachment_removals SET version=2');
    expect(db.prepare('PRAGMA foreign_key_check').get()).toBeUndefined();
  } finally {
    db.close();
  }
  fs.writeFileSync(join(folder, 'sha256'), createHash('sha256').update(fs.readFileSync(path)).digest('hex') + '\n');
  const target = join(dir, 'damaged');
  expect(() => restoreStorage(folder, target)).toThrow(/attachment history/);
  expect(fs.existsSync(join(target, 'prism.db'))).toBe(false);
});

test('schema 15 still requires all inherited files before an upgrade can begin', () => {
  const { dir, db, document, upload } = fixture();
  document(1, [upload(Buffer.from('original'))]);
  document(2, []);
  schemaFifteen(db);
  db.exec('DELETE FROM attachment_bindings WHERE version=2');
  expect(() => upgradeStorage(dir)).toThrow(/attachment history/);
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(15);
  expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='attachment_removals'").get()).toBeUndefined();
});

test('schema 15 upgrade backs up history first, rolls back a failed check and permits independent recovery', () => {
  const { dir, db, close, document, snapshot, upload, library, id } = fixture();
  const original = upload(Buffer.from('original'));
  const extra = upload(Buffer.from('extra'));
  const source = upload(Buffer.from('source'));
  document(1, [original]);
  document(2, [extra]);
  document(3, [], { restore: 1 });
  snapshot(1, [source]);
  snapshot(2, []);
  schemaFifteen(db);
  db.exec(`CREATE TRIGGER corrupt AFTER INSERT ON schema_migrations WHEN NEW.version=16
    BEGIN DELETE FROM attachment_bindings WHERE kind='source' AND version=2; END`);
  close();
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  expect(() => upgradeStorage(dir)).toThrow(/attachment history/);
  const old = new Database(join(dir, 'prism.db'));
  try {
    expect(old.prepare('PRAGMA user_version').get()?.user_version).toBe(15);
    expect(old.prepare('SELECT max(version) AS n FROM schema_migrations').get()?.n).toBe(15);
    expect(old.prepare("SELECT 1 FROM sqlite_schema WHERE name='attachment_removals'").get()).toBeUndefined();
    expect(old.prepare("SELECT attachment_id FROM attachment_bindings WHERE kind='source' AND version=2")
      .get()?.attachment_id).toBe(source.id);
    old.exec('DROP TRIGGER corrupt');
  } finally {
    old.close();
  }
  const folder = upgradeStorage(dir)!;
  const saved = new Database(join(folder, 'snapshot.sqlite'), { readOnly: true });
  try {
    expect(saved.prepare('PRAGMA user_version').get()?.user_version).toBe(15);
    expect(saved.prepare("SELECT 1 FROM sqlite_schema WHERE name='attachment_removals'").get()).toBeUndefined();
  } finally {
    saved.close();
  }
  const target = join(dir, 'recovered');
  restoreStorage(folder, target);
  expect(() => openStorage(target)).toThrow(/db:upgrade/);
  expect(upgradeStorage(target)).toBeTruthy();
  for (const directory of [dir, target]) {
    expect(upgradeStorage(directory)).toBeUndefined();
    const active = openStorage(directory);
    try {
      const files = active.documents.attachments;
      expect(files.list(library, 'document', id, 2)).toEqual([original, extra]);
      expect(files.list(library, 'document', id, 3)).toEqual([original]);
      expect(files.list(library, 'source', id, 2)).toEqual([source]);
      expect(Buffer.from(files.read(extra, 0, extra.size)).toString()).toBe('extra');
    } finally {
      active.close();
    }
  }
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
