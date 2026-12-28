import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { Attachment } from '../../packages/contracts/src/index.js';
import { attachmentInventory } from '../../packages/database/src/attachment-inventory.js';
import { backupStorage, openMemoryStorage, openStorage, restoreStorage } from '../../packages/database/src/index.js';
import { schemaVersion } from '../../packages/database/src/schema.js';
import { Database } from '../../packages/database/src/sqlite.js';

const zero = { files: 0, bytes: 0 };
const empty = { active: zero, trash: zero, history: zero, missing: zero, unbound: zero, staging: zero };

function fixture() {
  const temp = fs.mkdtempDisposableSync(join(tmpdir(), 'prism-inventory-'));
  const dir = temp.path;
  const storage = openStorage(dir);
  const db = new Database(join(dir, 'prism.db'));
  onTestFinished(() => {
    db.close();
    storage.close();
    temp.remove();
  });
  storage.auth.createOwner('owner', 'Tester', 'disabled');
  db.exec("INSERT INTO users(id,username,credential) VALUES ('other','Other','disabled'); PRAGMA query_only=ON");
  const store = storage.documents;
  const library = store.library('owner')!;
  const inventory = attachmentInventory(db, dir);

  function upload(text: string, name = '记录.bin'): Attachment {
    const bytes = Buffer.from(text);
    const id = randomUUID();
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    store.attachments.writeChunk(id, 0, bytes);
    store.attachments.finish(id, bytes.length, sha256);
    return { id, name, sha256, size: bytes.length };
  }
  function document(id: string, version: number, files: Attachment[], restore?: number, owner = 'owner') {
    const lib = store.library(owner)!;
    store.transaction(() => {
      store.append(lib, {
        id, version, parentId: null, title: id + (restore ?? version), markdown: '',
        authorId: owner, createdAt: 1, updatedAt: version,
      }, randomUUID(), 'synthetic', owner, null);
      if (restore) store.recordRestore(lib, id, version, restore, '核对');
      store.references.index(lib, id, version, restore);
      store.attachments.bind(lib, 'document', id, version, restore ?? (version === 1 ? null : version - 1), files);
    });
  }
  function source(version: number, files: Attachment[], removed: string[] = []) {
    store.transaction(() => {
      store.sources.append(library, {
        id: 'atlas', version, title: '资料' + version, url: '', author: '', published: '', text: '手稿',
        hasText: true, collectedAt: version, collectorId: 'owner',
      }, 'synthetic', 'owner', null);
      store.attachments.bind(library, 'source', 'atlas', version, version === 1 ? null : version - 1, files, removed);
    });
  }
  return { dir, db, store, library, inventory, upload, document, source, root: join(dir, 'attachments') };
}

test('one digest counts once across live heads, trashed revisions and historical bindings after a restore', () => {
  const { store, library, inventory, upload, document, source } = fixture();
  document('atlas', 1, [upload('shared')]);
  const old = upload('old');
  document('atlas', 2, [old, upload('')]);
  document('atlas', 3, [], 1);
  source(1, [upload('shared')]);
  expect(inventory.summary(library)).toEqual({
    ...empty, active: { files: 1, bytes: 6 }, history: { files: 2, bytes: 3 },
  });
  document('copy', 1, [upload('old')]);
  store.trash.move(library, 'copy', 1);
  expect(inventory.summary(library)).toEqual({
    ...empty, active: { files: 1, bytes: 6 }, trash: { files: 1, bytes: 3 }, history: { files: 1, bytes: 0 },
  });
  store.trash.move(library, 'atlas', 2);
  expect(inventory.summary(library)).toEqual({
    ...empty, active: { files: 1, bytes: 6 }, trash: { files: 2, bytes: 3 },
  });
  expect(inventory.uses(library, old.id, 0, 10)?.map(row => row.state)).toEqual(['trash', 'trash']);
  store.trash.restore(library, 'atlas');
  store.trash.restore(library, 'copy');
  expect(inventory.uses(library, old.id, 0, 10)?.map(row => row.state)).toEqual(['history', 'active']);
  expect(inventory.summary(library)).toEqual({
    ...empty, active: { files: 2, bytes: 9 }, history: { files: 1, bytes: 0 },
  });
});

test('removing one of two names for identical source bytes retains both historical uses', () => {
  const { library, inventory, upload, source } = fixture();
  const first = upload('same', '第一份');
  const second = upload('same', '第二份');
  source(1, [first, second]);
  source(2, [], [first.id]);
  expect(inventory.summary(library)).toEqual({ ...empty, active: { files: 1, bytes: 4 } });
  expect(inventory.uses(library, first.id, 0, 10)?.map(row => [row.name, row.version, row.state])).toEqual([
    [first.name, 1, 'history'], [second.name, 1, 'history'], [second.name, 2, 'active'],
  ]);
  source(3, [], [second.id]);
  expect(inventory.summary(library)).toEqual({ ...empty, history: { files: 1, bytes: 4 } });
  expect(inventory.uses(library, second.id, 0, 10)?.map(row => row.state)).toEqual(['history', 'history', 'history']);
});

test('uses page by sequence across exact revision titles, inherited files, source snapshots and trash', () => {
  const { store, library, inventory, upload, document, source } = fixture();
  const original = upload('same');
  const snapshot = upload('same', '资料.pdf');
  const copy = upload('same', '副本.bin');
  document('atlas', 1, [original]);
  document('atlas', 2, [upload('different')]);
  source(1, [snapshot]);
  source(2, []);
  document('copy', 1, [copy]);
  store.trash.move(library, 'copy', 1);

  const doc = { kind: 'document', targetId: 'atlas', attachmentId: original.id, name: original.name };
  const item = { kind: 'source', targetId: 'atlas', attachmentId: snapshot.id, name: snapshot.name };
  expect(inventory.uses(library, copy.id, 0, 2)).toEqual([
    { ...doc, seq: 1, title: 'atlas1', version: 1, state: 'history' },
    { ...doc, seq: 2, title: 'atlas2', version: 2, state: 'active' },
  ]);
  expect(inventory.uses(library, original.id, 2, 2)).toEqual([
    { ...item, seq: 4, title: '资料1', version: 1, state: 'history' },
    { ...item, seq: 5, title: '资料2', version: 2, state: 'active' },
  ]);
  expect(inventory.uses(library, snapshot.id, 5, 2)).toEqual([
    { seq: 6, kind: 'document', targetId: 'copy', title: 'copy1', version: 1, state: 'trash',
      attachmentId: copy.id, name: copy.name },
  ]);
  expect(inventory.uses(library, original.id, 6, 2)).toEqual([]);
});

test('other libraries cannot change retention priority, appear as unbound bytes or reveal names and bindings', () => {
  const { store, library, inventory, upload, document } = fixture();
  const shared = upload('same');
  const foreign = upload('private');
  document('atlas', 1, [shared]);
  store.trash.move(library, 'atlas', 1);
  document('atlas', 1, [{ ...shared, name: 'private-name' }, foreign], undefined, 'other');
  expect(inventory.summary(library)).toEqual({ ...empty, trash: { files: 1, bytes: 4 } });
  expect(inventory.summary(store.library('other')!)).toEqual({ ...empty, active: { files: 2, bytes: 11 } });
  expect(inventory.uses(library, foreign.id, 0, 10)).toBeUndefined();
  expect(inventory.uses(library, shared.id, 0, 10)).toEqual([
    { seq: 1, kind: 'document', targetId: 'atlas', title: 'atlas1', version: 1, state: 'trash',
      attachmentId: shared.id, name: shared.name },
  ]);
});

test('scanning never creates storage or alters pending uploads, unknown files or links', () => {
  const { dir, root, library, inventory, upload, store, document } = fixture();
  expect(inventory.summary(library)).toEqual(empty);
  expect(fs.existsSync(root)).toBe(false);
  const pending = upload('ready');
  const key = randomUUID();
  store.attachments.writeChunk(key, 0, Buffer.from('part'));
  const marker = join(dir, 'marker');
  fs.writeFileSync(marker, 'private');
  fs.symlinkSync(marker, join(root, 'a'.repeat(64)));
  fs.symlinkSync(marker, join(root, '.upload-' + randomUUID()));
  fs.linkSync(marker, join(root, 'b'.repeat(64)));
  fs.mkdirSync(join(root, 'c'.repeat(64)));
  fs.writeFileSync(join(root, '.upload-unknown'), 'unknown');
  const names = fs.readdirSync(root);
  expect(inventory.summary(library)).toEqual({
    ...empty, unbound: { files: 1, bytes: 5 }, staging: { files: 1, bytes: 4 },
  });
  expect(fs.readdirSync(root)).toEqual(names);
  expect(fs.readFileSync(marker, 'utf8')).toBe('private');
  document('atlas', 1, [pending]);
  store.attachments.writeChunk(key, 4, Buffer.from('ial'));
  expect(inventory.summary(library)).toEqual({
    ...empty, active: { files: 1, bytes: 5 }, staging: { files: 1, bytes: 7 },
  });
});

test('missing, wrong-sized and linked replicas retain their expected bytes without exposing storage paths', () => {
  const { db, dir, root, library, upload, document } = fixture();
  const small = upload('short');
  const linked = upload('linked');
  document('atlas', 1, [small, linked, upload('')]);
  const target = join(dir, 'isolated');
  const replica = join(target, 'attachments');
  fs.mkdirSync(replica, { recursive: true });
  fs.writeFileSync(join(replica, small.sha256), 'x');
  fs.symlinkSync(join(root, linked.sha256), join(replica, linked.sha256));
  const expected = { ...empty, active: { files: 3, bytes: 11 }, missing: { files: 3, bytes: 11 } };
  expect(attachmentInventory(db, target).summary(library)).toEqual(expected);
  expect(attachmentInventory(db).summary(library)).toEqual(expected);
  const alias = join(dir, 'alias');
  fs.mkdirSync(alias);
  fs.symlinkSync(root, join(alias, 'attachments'));
  expect(() => attachmentInventory(db, alias).summary(library)).toThrow(/^Attachment storage unavailable\.$/);
});

test('persistent scans share one in-flight read per library and see only committed revisions', async () => {
  const { db, store, inventory, library, document, upload } = fixture();
  document('atlas', 1, []);
  document('atlas', 2, [upload('first')]);
  document('atlas', 1, [upload('other-file')], undefined, 'other');
  const other = store.library('other')!;
  db.exec('PRAGMA query_only=OFF; BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE documents SET current_version=1 WHERE library_id=?').run(library);
    expect(inventory.summary(library).history).toEqual({ files: 1, bytes: 5 });
    const current = inventory.scan(library);
    expect(inventory.scan(library)).toBe(current);
    await expect(Promise.all([current, inventory.scan(other)])).resolves.toEqual([
      { ...empty, active: { files: 1, bytes: 5 } },
      { ...empty, active: { files: 1, bytes: 10 } },
    ]);
  } finally {
    db.exec('ROLLBACK');
  }
  store.trash.move(library, 'atlas', 1);
  await expect(inventory.scan(library)).resolves.toEqual({ ...empty, trash: { files: 1, bytes: 5 } });
});

test('a refresh after a commit waits for a new scan even while the preceding one is still running', async () => {
  const { store, inventory, library, document, upload } = fixture();
  document('atlas', 1, [upload('ready')]);
  const first = inventory.scan(library);
  store.trash.move(library, 'atlas', 1);
  const second = inventory.scan(library);
  expect(second).not.toBe(first);
  expect(inventory.scan(library)).toBe(second);
  document('copy', 1, [upload('new')]);
  expect(inventory.scan(library)).toBe(second);
  await first;
  await expect(second).resolves.toEqual({
    ...empty, active: { files: 1, bytes: 3 }, trash: { files: 1, bytes: 5 },
  });
});

test('a restored copy at the same pathname and with the same library ID cannot replace a running inventory', async () => {
  const temp = fs.mkdtempDisposableSync(join(tmpdir(), 'prism-inventory-switch-'));
  const dir = join(temp.path, 'live');
  const offline = join(temp.path, 'offline');
  const clone = join(temp.path, 'clone');
  const storage = openStorage(dir);
  onTestFinished(() => {
    storage.close();
    temp.remove();
  });
  storage.auth.createOwner('owner', 'Tester', 'disabled');
  const { inventory, library } = storage.documents;
  const id = library('owner')!;
  restoreStorage(backupStorage(dir), clone);
  const other = openStorage(clone);
  try {
    expect(other.documents.library('owner')).toBe(id);
    other.documents.attachments.writeChunk(randomUUID(), 0, Buffer.from('private'));
  } finally {
    other.close();
  }
  fs.renameSync(dir, offline);
  fs.renameSync(clone, dir);
  try {
    await expect(inventory.scan(id)).rejects.toThrow(/^Attachment storage unavailable\.$/);
  } finally {
    fs.renameSync(dir, clone);
    fs.renameSync(offline, dir);
  }
  await expect(inventory.scan(id)).resolves.toEqual(empty);
});

test('a failed scan never creates, upgrades or switches databases and can be retried', async () => {
  const { db, dir, store, library } = fixture();
  const { inventory } = store;
  const error = /^Attachment storage unavailable\.$/;
  const sibling = join(dir, 'sibling');
  fs.mkdirSync(sibling);
  await expect(attachmentInventory(db, sibling).scan(library)).rejects.toThrow(error);
  expect(fs.readdirSync(sibling)).toEqual([]);
  const unrelated = openStorage(sibling);
  try {
    unrelated.auth.createOwner('someone', 'Another', 'disabled');
    const id = unrelated.documents.library('someone')!;
    await expect(attachmentInventory(db, sibling).scan(id)).rejects.toThrow(error);
    await expect(inventory.scan(id)).rejects.toThrow(error);
  } finally {
    unrelated.close();
  }
  db.exec('PRAGMA query_only=OFF; PRAGMA user_version=' + (schemaVersion - 1));
  const failed = inventory.scan(library);
  expect(inventory.scan(library)).toBe(failed);
  await expect(failed).rejects.toThrow(error);
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(schemaVersion - 1);
  db.exec('PRAGMA user_version=' + schemaVersion);
  await expect(inventory.scan(library)).resolves.toEqual(empty);
  expect(fs.existsSync(join(dir, 'attachments'))).toBe(false);
});

test('memory scans observe the temporary store at call time without opening a persistent database', async () => {
  const storage = openMemoryStorage();
  try {
    storage.auth.createOwner('owner', 'Tester', 'disabled');
    const { inventory, attachments, library } = storage.documents;
    const id = library('owner')!;
    const first = inventory.scan(id);
    attachments.writeChunk(randomUUID(), 0, Buffer.from('part'));
    await expect(first).resolves.toEqual(empty);
    await expect(inventory.scan(id)).resolves.toEqual({ ...empty, staging: { files: 1, bytes: 4 } });
  } finally {
    storage.close();
  }
});
