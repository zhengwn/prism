import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { Attachment, Citation } from '../../packages/contracts/src/index.js';
import { backupStorage, openStorage, restoreStorage, upgradeStorage } from '../../packages/database/src/index.js';
import { deliveryStore } from '../../packages/database/src/delivery.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { schemaThirteen } from './storage-schema.js';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const bucket = digest('isolated object store');
const destination = digest('private destination');
const files = [
  { path: '项目/验收.md', sha256: digest('验收') },
  { path: '附件/记录.bin', sha256: digest('记录') },
];

function fixture() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'prism-delivery-'));
  const dir = temp.path;
  const storage = openStorage(dir);
  const db = new Database(join(dir, 'prism.db'));
  const close = () => {
    if (db.isOpen) db.close();
    storage.close();
  };
  onTestFinished(() => { close(); temp.remove(); });
  storage.auth.createOwner('owner', 'Tester', 'disabled');
  const store = storage.documents;
  const library = store.library('owner')!;

  function upload(text: string): Attachment {
    const id = randomUUID();
    const bytes = Buffer.from(text);
    const file = { id, name: '记录.bin', size: bytes.length, sha256: digest(text) };
    store.attachments.writeChunk(id, 0, bytes);
    store.attachments.finish(id, file.size, file.sha256);
    return file;
  }
  function document(id: string, version = 1, attachments: Attachment[] = [], restore?: number, citations: Citation[] = []) {
    store.transaction(() => {
      store.append(library, {
        id, version, parentId: null, title: id, markdown: '修订 ' + (restore ?? version),
        authorId: 'owner', createdAt: 1, updatedAt: version,
      }, randomUUID(), 'synthetic', 'owner', null);
      store.references.index(library, id, version, restore);
      if (restore !== undefined) store.recordRestore(library, id, version, restore, '重新核对');
      store.attachments.bind(library, 'document', id, version, restore ?? (version === 1 ? null : version - 1), attachments);
      store.sources.cite(library, id, version, citations);
    });
  }
  function snapshot(version: number, attachments: Attachment[] = []) {
    store.transaction(() => {
      store.sources.append(library, {
        id: 'paper', title: '论文', version, url: '', author: '作者', published: '', text: '依据 ' + version,
        hasText: true, collectorId: 'owner', collectedAt: version,
      }, 'synthetic', 'owner', null);
      store.attachments.bind(library, 'source', 'paper', version, version === 1 ? null : version - 1, attachments);
    });
  }

  return { dir, db, close, store, library, upload, document, snapshot, delivery: store.delivery };
}

test('generation tracks committed content, relationships, moves and trash but ignores rolled-back changes', () => {
  const { delivery, library, document, snapshot, store } = fixture();
  const changed = (work: () => void) => {
    const before = delivery.generation();
    work();
    expect(delivery.generation()).toBeGreaterThan(before);
  };
  expect(delivery.generation()).toBe(1);
  changed(() => document('atlas'));
  changed(() => document('review'));
  changed(() => snapshot(1));
  changed(() => document('review', 2, [], undefined, [{ sourceId: 'paper', snapshot: 1, locator: 'p1' }]));
  changed(() => snapshot(2));
  changed(() => store.sources.associate(library, 'paper', 'review', true));
  const linked = delivery.generation();
  store.sources.associate(library, 'paper', 'review', true);
  expect(delivery.generation()).toBe(linked);
  changed(() => store.sources.associate(library, 'paper', 'review', false));
  changed(() => store.tree.move(library, 'review', 'atlas'));
  changed(() => store.trash.move(library, 'atlas', 2));
  const removed = delivery.generation();
  expect(() => store.transaction(() => {
    store.trash.restore(library, 'atlas');
    throw new Error('preview');
  })).toThrow('preview');
  expect(delivery.generation()).toBe(removed);
  changed(() => store.trash.restore(library, 'atlas'));
});

test('the storage switch compares both the previous target and the complete distinct history', () => {
  const { store, library, delivery, upload, document, snapshot, dir, close } = fixture();
  expect(delivery.target()).toBeNull();
  const unbound = upload('pending');
  expect(delivery.files()).toEqual([]);
  expect(Buffer.from(delivery.read(unbound, 0, unbound.size)).toString()).toBe('pending');
  const first = upload('initial');
  const later = upload('older snapshot');
  document('report', 1, [first]);
  const stale = delivery.files();
  document('report', 2, [later]);
  document('report', 3, [], 1);
  store.trash.move(library, 'report', 42);
  snapshot(1, [upload('initial')]);
  snapshot(2, [upload('')]);
  expect(() => delivery.switchTarget(null, bucket, stale)).toThrow(/list changed/);
  const all = delivery.files();
  expect(all.map(file => file.sha256)).toEqual([first.sha256, later.sha256, digest('')].sort());
  expect(() => delivery.switchTarget(null, bucket, all.map(file => ({ ...file, size: file.size + 1 })))).toThrow();
  expect(() => delivery.switchTarget(null, 'invalid', all)).toThrow();
  expect(delivery.target()).toBeNull();
  const generation = delivery.generation();
  delivery.switchTarget(null, bucket, all);
  expect(() => delivery.switchTarget(null, null, all)).toThrow(/backend changed/);
  expect(delivery.generation()).toBe(generation);
  close();
  const restarted = openStorage(dir);
  try {
    const reopened = restarted.documents.delivery;
    expect(reopened.target()).toBe(bucket);
    expect(reopened.files()).toEqual(all);
    expect(Buffer.from(reopened.read(later, 0, later.size)).toString()).toBe('older snapshot');
    reopened.switchTarget(bucket, null, all);
    expect(reopened.target()).toBeNull();
  } finally {
    restarted.close();
  }
});

test('publication runs under the generation check and only complete manifests replace prior results', () => {
  const { db, dir, delivery, document, close } = fixture();
  const elsewhere = digest('another destination');
  expect(delivery.ledger(destination)).toBeUndefined();
  const version = delivery.generation();
  delivery.commit(destination, version, files);
  delivery.commit(elsewhere, version, []);
  const previous = delivery.ledger(destination)!;
  expect(previous).toMatchObject({ generation: version, completedAt: expect.any(Number), files });
  document('later');
  const publish = vi.fn();
  expect(() => delivery.commit(destination, version, [], publish)).toThrow(/generation changed/);
  expect(publish).not.toHaveBeenCalled();
  const current = delivery.generation();
  expect(() => delivery.commit(destination, current, files, () => {
    expect(delivery.ledger(destination)).toEqual(previous);
    expect(() => db.exec('BEGIN IMMEDIATE')).toThrow(/locked/);
    throw new Error('external modification');
  })).toThrow('external modification');
  expect(delivery.ledger(destination)).toEqual(previous);
  db.exec("CREATE TRIGGER stop_ledger BEFORE INSERT ON export_files WHEN NEW.ordinal=1 BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  expect(() => delivery.commit(destination, current, files)).toThrow(/interrupted/);
  expect(delivery.ledger(destination)).toEqual(previous);
  db.exec('DROP TRIGGER stop_ledger');
  delivery.commit(destination, current, files.slice(1), publish);
  expect(publish).toHaveBeenCalledOnce();
  expect(delivery.generation()).toBe(current);
  close();
  const copy = openStorage(dir);
  try {
    expect(copy.documents.delivery.ledger(destination)).toMatchObject({ generation: current, files: files.slice(1) });
    expect(copy.documents.delivery.ledger(elsewhere)).toMatchObject({ generation: version, files: [] });
  } finally {
    copy.close();
  }
});

test('incremental ledgers leave unchanged ordinals in place and reject a stale base before publishing', () => {
  const { db, delivery } = fixture();
  const generation = delivery.generation();
  delivery.commit(destination, generation, files);
  db.exec(`CREATE TRIGGER untouched BEFORE DELETE ON export_files WHEN OLD.ordinal=0
    BEGIN SELECT RAISE(ABORT, 'stable file touched'); END`);
  const updated = [files[0]!, { ...files[1]!, sha256: digest('new') }];
  delivery.commit(destination, generation, updated, undefined, files);
  expect(delivery.ledger(destination)?.files).toEqual(updated);
  const publish = vi.fn();
  expect(() => delivery.commit(destination, generation, files, publish, files)).toThrow(/manifest changed/);
  expect(publish).not.toHaveBeenCalled();
  db.exec('DROP TRIGGER untouched');
  delivery.commit(destination, generation, files.toReversed(), publish, updated);
  expect(delivery.ledger(destination)?.files).toEqual(files.toReversed());
  delivery.commit(destination, generation, [], publish, files.toReversed());
  expect(delivery.ledger(destination)?.files).toEqual([]);
});

test.each(['same', 'other'])('incremental publication rechecks rows changed on the %s connection after preflight', connection => {
  const { db, delivery } = fixture();
  const service = connection === 'same' ? deliveryStore(db, delivery.read) : delivery;
  const generation = delivery.generation();
  delivery.commit(destination, generation, files);
  const previous = service.ledger(destination)!;
  db.exec('DELETE FROM export_files WHERE ordinal=1');
  const publish = vi.fn();
  expect(() => service.commit(destination, generation, files, publish, previous.files)).toThrow(/manifest/);
  expect(publish).not.toHaveBeenCalled();
});

test('unsafe paths, malformed digests and duplicate paths are rejected before publishing', () => {
  const { delivery } = fixture();
  const publish = vi.fn();
  const commit = (data: typeof files, key = destination) => delivery.commit(key, delivery.generation(), data, publish);
  for (const path of ['', '/absolute', '../outside', 'a/../../b', 'a\\b', 'a/./b', 'a\0b', 'C:/x']) {
    expect(() => commit([{ path, sha256: bucket }])).toThrow();
  }
  expect(() => commit([...files, ...files])).toThrow();
  expect(() => commit([{ path: 'doc.md', sha256: 'bad' }])).toThrow();
  expect(() => commit(files, '/absolute/destination')).toThrow();
  expect(publish).not.toHaveBeenCalled();
  expect(delivery.ledger(destination)).toBeUndefined();
});

test('isolated recovery retains every local file and clears all object-store and export assignments', () => {
  const { dir, library, store, document, delivery, upload } = fixture();
  const file = upload('归档图像');
  document('notes', 1, [file]);
  store.trash.move(library, 'notes', 8);
  delivery.switchTarget(null, bucket, delivery.files());
  delivery.commit(destination, delivery.generation(), files);
  const target = join(dir, 'recovered');
  restoreStorage(backupStorage(dir), target);
  const copy = openStorage(target);
  try {
    const recovered = copy.documents.delivery;
    expect(recovered.target()).toBeNull();
    expect(recovered.ledger(destination)).toBeUndefined();
    expect(recovered.generation()).toBe(delivery.generation());
    expect(recovered.files()).toEqual(delivery.files());
    expect(Buffer.from(recovered.read(file, 0, file.size)).toString()).toBe('归档图像');
    expect(delivery.target()).toBe(bucket);
    expect(delivery.ledger(destination)?.files).toEqual(files);
  } finally {
    copy.close();
  }
});

test('unverified ledgers cannot be used for overwrite decisions or accepted as a valid backup', () => {
  const { dir, db, delivery } = fixture();
  delivery.commit(destination, delivery.generation(), files);
  const folder = backupStorage(dir);
  db.exec('DELETE FROM export_files WHERE ordinal=1');
  expect(() => delivery.ledger(destination)).toThrow(/manifest/);
  expect(() => backupStorage(dir)).toThrow(/manifest/);
  const path = join(folder, 'snapshot.sqlite');
  const copy = new Database(path);
  try {
    copy.exec('UPDATE export_ledgers SET generation=generation+1');
  } finally {
    copy.close();
  }
  writeFileSync(join(folder, 'sha256'), createHash('sha256').update(readFileSync(path)).digest('hex') + '\n');
  const target = join(dir, 'bad');
  expect(() => restoreStorage(folder, target)).toThrow(/generation/);
  expect(existsSync(join(target, 'prism.db'))).toBe(false);
});

test('schema 13 upgrade backs up the previous revision and rolls back an interrupted migration', () => {
  const { db, dir, library, close, document, upload } = fixture();
  const file = upload('old');
  document('doc', 1, [file]);
  schemaThirteen(db);
  db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON schema_migrations WHEN NEW.version=14
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  close();
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  expect(() => upgradeStorage(dir)).toThrow(/interrupted/);
  const old = new Database(join(dir, 'prism.db'));
  try {
    expect(old.prepare('PRAGMA user_version').get()?.user_version).toBe(13);
    expect(old.prepare("SELECT 1 FROM sqlite_schema WHERE name='delivery_state'").get()).toBeUndefined();
    old.exec('DROP TRIGGER interrupt');
  } finally {
    old.close();
  }
  const backup = upgradeStorage(dir)!;
  const snapshot = new Database(join(backup, 'snapshot.sqlite'), { readOnly: true });
  try {
    expect(snapshot.prepare('PRAGMA user_version').get()?.user_version).toBe(13);
    expect(readFileSync(join(backup, 'attachments', file.sha256), 'utf8')).toBe('old');
  } finally {
    snapshot.close();
  }
  const active = openStorage(dir);
  try {
    expect(active.documents.delivery.target()).toBeNull();
    expect(active.documents.delivery.generation()).toBe(1);
    expect(active.documents.attachments.list(library, 'document', 'doc', 1)).toEqual([file]);
    expect(upgradeStorage(dir)).toBeUndefined();
  } finally {
    active.close();
  }
});
