import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { Agents, Documents } from '../../packages/core/src/index.js';
import {
  backupStorage, createCheckedBackup, inspectStorage, InspectionError, openStorage, rehearseBackup, restoreStorage, storageFootprint,
  upgradeStorage,
} from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { schemaFifteen } from './storage-schema.js';

const owner = 'owner';
const stamp = (baseVersion = 0) => ({ requestId: randomUUID(), baseVersion });

function fixture() {
  const root = fs.mkdtempDisposableSync(join(tmpdir(), 'prism-inspect-'));
  const data = join(root.path, 'live');
  const archive = join(root.path, 'archive');
  const scratch = join(root.path, 'scratch');
  fs.mkdirSync(archive);
  fs.mkdirSync(scratch);
  const storage = openStorage(data);
  const docs = new Documents(storage.documents);
  const db = new Database(join(data, 'prism.db'));
  onTestFinished(() => {
    docs.attachments.close();
    db.close();
    storage.close();
    root.remove();
  });
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  function upload(bytes: Buffer) {
    return docs.attachments.upload(owner, {
      id: randomUUID(), name: 'Private.txt', size: bytes.length, offset: 0,
    }, bytes).id;
  }
  return { root: root.path, data, archive, scratch, storage, docs, db, upload };
}

function failure(reason: InspectionError['reason'], work: () => unknown) {
  expect(work).toThrow(expect.objectContaining({
    reason, message: 'Inspection failed: ' + reason, constructor: InspectionError,
  }));
}

test('inspection reads committed WAL and all distinct historical objects without copying attachments or repairing data', () => {
  const { docs, storage, db, data, scratch, upload } = fixture();
  const bytes = Buffer.alloc(200_000, 65);
  const first = docs.write(owner, null, { ...stamp(), title: 'Historical', uploadIds: [upload(bytes), upload(bytes)] });
  const file = first.attachments![0]!;
  docs.write(owner, first.id, { ...stamp(1), removeAttachmentIds: first.attachments!.map(item => item.id) });
  docs.sources.write(owner, null, { ...stamp(), title: 'Source', uploadIds: [upload(Buffer.alloc(0))] });
  upload(Buffer.from('unbound'));
  storage.documents.attachments.writeChunk(randomUUID(), 0, Buffer.from('pending'));
  const stats = { schema: 16, files: 2, bytes: bytes.length };
  const databaseBytes = Number(db.prepare('PRAGMA page_count').get()?.page_count)
    * Number(db.prepare('PRAGMA page_size').get()?.page_size);
  const generation = storage.documents.delivery.generation();
  db.exec('BEGIN IMMEDIATE; DELETE FROM search_rows');
  const read = vi.spyOn(fs, 'readSync');
  try {
    expect(storageFootprint(data)).toEqual({ ...stats, databaseBytes });
    expect(inspectStorage(data, scratch)).toEqual(stats);
    expect(read.mock.calls.filter(([, block]) => block.byteLength <= 65536).length).toBeGreaterThanOrEqual(4);
  } finally {
    read.mockRestore();
    db.exec('ROLLBACK');
  }
  expect(storage.documents.delivery.generation()).toBe(generation);
  expect(fs.readdirSync(scratch)).toEqual([]);
  const path = join(data, 'attachments', file.sha256);
  fs.writeFileSync(path, Buffer.alloc(bytes.length, 66));
  failure('attachments', () => inspectStorage(data, scratch));
  expect(fs.readFileSync(path)[0]).toBe(66);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test('automatic backups keep the manual format and rehearse a real independent restore with read-back', () => {
  const { docs, data, storage, db, archive, scratch, upload } = fixture();
  const file = Buffer.from('original');
  const page = docs.write(owner, null, { ...stamp(), title: 'Shared', uploadIds: [upload(file)] });
  const agents = new Agents(storage.agents);
  const { apiKey } = agents.create(owner, { name: 'A', rootId: page.id });
  const inactive = agents.create(owner, { name: 'B', rootId: page.id });
  agents.revoke(owner, inactive.connection.id);
  storage.auth.issue('recover', 'digest', 1);
  db.exec("INSERT INTO web_sessions VALUES('ongoing','owner',1)");
  const folder = createCheckedBackup(data, archive);
  expect(fs.statSync(join(folder, 'snapshot.sqlite')).mode & 0o777).toBe(0o600);
  expect(basename(folder)).toMatch(/^prism-\d+-[a-zA-Z0-9]{6}$/);
  expect(fs.readdirSync(archive)).toEqual([basename(folder)]);
  const snapshot = fs.readFileSync(join(folder, 'snapshot.sqlite'));
  const digest = fs.readFileSync(join(folder, 'sha256'));
  docs.write(owner, page.id, { ...stamp(1), title: 'Later' });
  const publish = vi.spyOn(fs, 'linkSync');
  try {
    expect(rehearseBackup(folder, scratch)).toEqual({ schema: 16, files: 1, bytes: file.length });
    expect(publish).toHaveBeenCalledOnce();
    expect(basename(String(publish.mock.calls[0]![1]))).toBe('prism.db');
  } finally {
    publish.mockRestore();
  }
  expect(fs.readdirSync(scratch)).toEqual([]);
  expect(agents.authenticate(apiKey).authorize().name).toBe('A');
  expect(db.prepare('SELECT digest FROM web_sessions').get()?.digest).toBe('ongoing');
  expect(db.prepare('SELECT digest FROM owner_code').get()?.digest).toBe('digest');
  expect(docs.read(owner, page.id).title).toBe('Later');
  expect(fs.readdirSync(folder).sort()).toEqual(['attachments', 'sha256', 'snapshot.sqlite']);
  expect(fs.readFileSync(join(folder, 'snapshot.sqlite'))).toEqual(snapshot);
  expect(fs.readFileSync(join(folder, 'sha256'))).toEqual(digest);
});

test.each([0o644, 0o400])('restore produces private writable files without changing an export (mode %i)', mode => {
  const { data, docs, root, scratch, upload } = fixture();
  const page = docs.write(owner, null, { ...stamp(), title: 'Proof', uploadIds: [upload(Buffer.from('abc'))] });
  const blob = join('attachments', page.attachments![0]!.sha256);
  const folder = backupStorage(data);
  const source = join(root, 'export');
  const target = join(root, 'restored');
  const permissions = (file: string) => fs.statSync(file).mode & 0o777;
  const files = ['snapshot.sqlite', 'sha256', blob];
  for (const file of files) expect(permissions(join(folder, file))).toBe(0o600);
  fs.cpSync(folder, source, { recursive: true });
  for (const file of files) fs.chmodSync(join(source, file), mode);

  expect(rehearseBackup(source, scratch)).toEqual({ schema: 16, files: 1, bytes: 3 });
  restoreStorage(source, target);
  expect(permissions(target)).toBe(0o700);
  expect(permissions(join(target, 'prism.db'))).toBe(0o600);
  expect(permissions(join(target, blob))).toBe(0o600);
  const restored = openStorage(target, { create: false });
  try {
    const copy = new Documents(restored.documents);
    expect(copy.read(owner, page.id)).toEqual(page);
    expect(copy.write(owner, page.id, { ...stamp(1), title: 'Reopened' }).version).toBe(2);
    for (const file of ['prism.db-wal', 'prism.db-shm']) expect(permissions(join(target, file))).toBe(0o600);
  } finally {
    restored.close();
  }
  for (const file of files) {
    expect(permissions(join(source, file))).toBe(mode);
    expect(fs.readFileSync(join(source, file)).equals(fs.readFileSync(join(folder, file)))).toBe(true);
  }
});

test('failure to set private restore permissions leaves the restore marker and never publishes a database', () => {
  const { data, root } = fixture();
  const folder = backupStorage(data);
  const target = join(root, 'incomplete');
  const chmod = vi.spyOn(fs, 'fchmodSync').mockImplementationOnce(() => { throw new Error('mode failed'); });
  try {
    expect(() => restoreStorage(folder, target)).toThrow('mode failed');
  } finally {
    chmod.mockRestore();
  }
  expect(fs.existsSync(join(target, 'prism.db'))).toBe(false);
  expect(() => openStorage(target)).toThrow(/Incomplete restore/);
});

test.each([true, false])('a substituted manual snapshot cannot be published or recursively removed (interrupted=%s)', interrupted => {
  const { data, root, archive, scratch } = fixture();
  const manual = backupStorage(data);
  const moved = join(root, 'moved');
  let staged = '';
  failure('backup', () => createCheckedBackup(data, archive, folder => {
    staged = folder;
    fs.renameSync(folder, moved);
    fs.renameSync(manual, folder);
    if (interrupted) throw new Error('interrupted');
  }));
  expect(fs.readdirSync(archive)).toEqual([basename(dirname(staged))]);
  expect(rehearseBackup(staged, scratch)).toMatchObject({ schema: 16 });
  expect(rehearseBackup(moved, scratch)).toMatchObject({ schema: 16 });
});

test('rehearsal catches damage after SQLite publication and leaves the input intact on failure', () => {
  const { docs, data, archive, scratch, upload } = fixture();
  const page = docs.write(owner, null, { ...stamp(), title: 'Shared', uploadIds: [upload(Buffer.from('x'))] });
  const hash = page.attachments![0]!.sha256;
  const folder = backupStorage(data, archive);
  const link = fs.linkSync;
  const damage = vi.spyOn(fs, 'linkSync').mockImplementationOnce((from, to) => {
    link(from, to);
    fs.writeFileSync(join(dirname(String(to)), 'attachments', hash), 'y');
  });
  try {
    failure('attachments', () => rehearseBackup(folder, scratch));
  } finally {
    damage.mockRestore();
  }
  expect(fs.readdirSync(scratch)).toEqual([]);
  expect(fs.readFileSync(join(folder, 'attachments', hash), 'utf8')).toBe('x');
  expect(rehearseBackup(folder, scratch)).toEqual({ schema: 16, files: 1, bytes: 1 });
  fs.appendFileSync(join(folder, 'snapshot.sqlite'), 'damage');
  failure('backup', () => rehearseBackup(folder, scratch));
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test('interrupted recovery never cleans up a directory substituted for the temporary restored copy', () => {
  const { data, archive, root, scratch } = fixture();
  const source = backupStorage(data, archive);
  const manual = backupStorage(data, archive);
  const link = fs.linkSync;
  let target = '';
  const changed = vi.spyOn(fs, 'linkSync').mockImplementationOnce((from, to) => {
    link(from, to);
    target = dirname(String(to));
    fs.renameSync(target, join(root, 'original'));
    fs.renameSync(manual, target);
  });
  try {
    failure('backup', () => rehearseBackup(source, scratch));
  } finally {
    changed.mockRestore();
  }
  expect(fs.existsSync(join(target, 'snapshot.sqlite'))).toBe(true);
  expect(rehearseBackup(target, scratch)).toMatchObject({ schema: 16 });
});

test('rehearsal and inspection of an old service schema do not upgrade, reconnect or modify it', () => {
  const { data, archive, db, docs, scratch, upload } = fixture();
  docs.write(owner, null, { ...stamp(), title: 'Old', uploadIds: [upload(Buffer.from('a'))] });
  schemaFifteen(db);
  const folder = backupStorage(data, archive);
  const expected = { schema: 15, files: 1, bytes: 1 };
  expect(rehearseBackup(folder, scratch)).toEqual(expected);
  expect(inspectStorage(data, scratch)).toEqual(expected);
  expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(15);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test.each([
  'DROP TABLE tree_requests',
  'DROP VIEW live_documents',
  'DROP TRIGGER agent_root_permission',
  'ALTER TABLE tree_requests RENAME COLUMN result TO unusable',
  'ALTER TABLE owner_code ADD COLUMN legacy INTEGER',
  'ALTER TABLE documents ADD COLUMN legacy TEXT NOT NULL',
  'ALTER TABLE schema_migrations DROP COLUMN applied_at',
])('a copy with valid SQLite pages but incomplete service schema cannot become a recovery point: %s', damage => {
  const { data, archive, db, scratch, root } = fixture();
  db.exec(damage);
  expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
  // The ordinary backup preserves the source. Its checksum alone cannot guarantee readiness.
  const saved = backupStorage(data, archive);
  failure('database', () => inspectStorage(data, scratch));
  failure('database', () => createCheckedBackup(data, archive));
  failure('database', () => rehearseBackup(saved, scratch));
  const target = join(root, 'failed');
  expect(() => restoreStorage(saved, target)).toThrow();
  expect(fs.existsSync(join(target, 'prism.db'))).toBe(false);
  expect(() => openStorage(target)).toThrow(/Incomplete restore/);
  expect(fs.readdirSync(archive)).toEqual([basename(saved)]);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test.each(['DROP TABLE tree_requests', 'ALTER TABLE owner_code ADD COLUMN legacy INTEGER'])(
  'an upgrade rolls back an unusable result and preserves its pre-upgrade snapshot: %s', damage => {
    const { data, db, scratch } = fixture();
    schemaFifteen(db);
    db.exec(damage);
    expect(() => upgradeStorage(data)).toThrow();
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(15);
    expect(db.prepare('SELECT max(version) AS version FROM schema_migrations').get()?.version).toBe(15);
    const backups = join(data, 'backups');
    const dirs = fs.readdirSync(backups);
    expect(dirs).toHaveLength(1);
    expect(rehearseBackup(join(backups, dirs[0]!), scratch).schema).toBe(15);
  },
);

test('local extensions do not change the layout of service tables', () => {
  const { data, db, scratch, root } = fixture();
  db.exec('CREATE TABLE local_notes (value TEXT); CREATE INDEX local_titles ON revisions(title)');
  const saved = createCheckedBackup(data, scratch);
  const target = join(root, 'restored');
  restoreStorage(saved, target);
  const restored = openStorage(target, { create: false });
  try {
    restored.auth.issue('recover', 'digest', 123);
    expect(restored.auth.accepts('recover', 'digest', 1)).toBe(true);
  } finally {
    restored.close();
  }
});

test('manual and pre-upgrade backups return reusable physical paths through a linked backup root', () => {
  const { data, db, scratch, root, archive } = fixture();
  const alias = join(data, 'backups');
  fs.symlinkSync(archive, alias);
  const current = backupStorage(data, join(alias, 'nested'));
  expect(current).toBe(fs.realpathSync.native(current));
  expect(rehearseBackup(current, scratch).schema).toBe(16);
  restoreStorage(current, join(root, 'recovered'));
  schemaFifteen(db);
  const prior = upgradeStorage(data)!;
  expect(prior).toBe(fs.realpathSync.native(prior));
  expect(rehearseBackup(prior, scratch).schema).toBe(15);
  restoreStorage(prior, join(root, 'prior'));
  expect(inspectStorage(join(root, 'prior'), scratch).schema).toBe(15);
});

test('a different snapshot cannot be used as a restore, backup or scratch directory', () => {
  const { data, root, archive } = fixture();
  const source = backupStorage(data, archive);
  const other = createCheckedBackup(data, archive);
  const before = fs.readdirSync(other);
  const alias = join(root, 'backup-link');
  fs.symlinkSync(other, alias);
  failure('backup', () => restoreStorage(source, join(other, 'new')));
  failure('backup', () => backupStorage(data, join(alias, 'new', 'nested')));
  failure('backup', () => createCheckedBackup(data, other));
  failure('backup', () => rehearseBackup(source, other));
  failure('backup', () => inspectStorage(data, other));
  expect(fs.readdirSync(other)).toEqual(before);
  expect(rehearseBackup(other).schema).toBe(16);
});

test('a malformed 65-byte checksum is rejected consistently with the Ubuntu restore kit', () => {
  const { data, root, scratch } = fixture();
  const source = backupStorage(data);
  const file = join(source, 'sha256');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').trimEnd() + ' ');
  failure('backup', () => rehearseBackup(source, scratch));
  const target = join(root, 'failed');
  expect(() => restoreStorage(source, target)).toThrow(/checksum/);
  expect(fs.existsSync(join(target, 'prism.db'))).toBe(false);
});

test('manual recovery keeps the snapshot tree read-only and requires a separate real directory', () => {
  const { data, root, archive } = fixture();
  const source = backupStorage(data, archive);
  const before = fs.readdirSync(source);
  const alias = join(root, 'alias');
  fs.symlinkSync(archive, alias);
  for (const target of [join(source, 'restore'), join(alias, basename(source), 'restore')]) {
    expect(() => restoreStorage(source, target)).toThrow();
  }
  expect(() => restoreStorage(join(alias, basename(source)), join(root, 'other'))).toThrow();
  expect(fs.readdirSync(source)).toEqual(before);
  expect(fs.existsSync(join(root, 'other'))).toBe(false);
  const sibling = source + '-restored';
  restoreStorage(source, sibling);
  expect(fs.existsSync(join(sibling, 'prism.db'))).toBe(true);
});

test('direct restore resolves the destination once, just like the maintenance CLI', () => {
  const { data, root, archive } = fixture();
  const source = backupStorage(data, archive);
  fs.mkdirSync(join(source, 'sub'));
  const alias = join(root, 'alias');
  fs.symlinkSync(join(source, 'sub'), alias);
  const before = fs.readdirSync(source);
  restoreStorage(source, alias + '/../copy');
  expect(fs.readdirSync(source)).toEqual(before);
  expect(fs.existsSync(join(root, 'copy', 'prism.db'))).toBe(true);
});

test('failed checks report index and attachment failures without publishing snapshots', () => {
  const { data, archive, db, docs, scratch, upload } = fixture();
  const file = docs.write(owner, null, { ...stamp(), title: 'Original', uploadIds: [upload(Buffer.from('a'))] }).attachments![0]!;
  const manual = backupStorage(data, archive);
  const path = join(data, 'attachments', file.sha256);
  fs.unlinkSync(path);
  failure('attachments', () => createCheckedBackup(data, archive));
  expect(fs.readdirSync(archive)).toEqual([basename(manual)]);
  fs.writeFileSync(path, 'a');
  db.exec("UPDATE search_rows SET body='damaged'");
  failure('index', () => createCheckedBackup(data, archive));
  failure('index', () => inspectStorage(data, scratch));
  expect(db.prepare('SELECT body FROM search_rows').get()?.body).toBe('damaged');
  expect(fs.readdirSync(archive)).toEqual([basename(manual)]);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test('inspections refuse missing instances, linked paths and backups as scratch space', () => {
  const { root, data, archive, scratch } = fixture();
  const missing = join(root, 'missing');
  failure('database', () => inspectStorage(missing, scratch));
  failure('database', () => storageFootprint(missing));
  expect(fs.existsSync(missing)).toBe(false);
  const folder = createCheckedBackup(data, archive);
  const alias = join(root, 'alias');
  fs.symlinkSync(root, alias);
  failure('database', () => inspectStorage(join(alias, 'live'), scratch));
  failure('backup', () => createCheckedBackup(data, join(alias, 'archive')));
  failure('backup', () => rehearseBackup(join(alias, 'archive', basename(folder)), scratch));
  failure('backup', () => rehearseBackup(folder, join(alias, 'scratch')));
  failure('backup', () => rehearseBackup(folder, folder));
  expect(fs.readdirSync(folder).sort()).toEqual(['sha256', 'snapshot.sqlite']);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test('space failures from restore and attachment writes are redacted and incomplete work is cleaned up', () => {
  const { docs, data, archive, scratch, upload } = fixture();
  docs.write(owner, null, { ...stamp(), title: 'Private', uploadIds: [upload(Buffer.from('test'))] });
  const folder = backupStorage(data, archive);
  const full = () => { throw Object.assign(new Error('private path'), { code: 'ENOSPC' }); };
  const copy = vi.spyOn(fs, 'copyFileSync').mockImplementationOnce(full);
  try {
    failure('space', () => rehearseBackup(folder, scratch));
  } finally {
    copy.mockRestore();
  }
  const write = vi.spyOn(fs, 'writeSync').mockImplementationOnce(full);
  try {
    failure('space', () => createCheckedBackup(data, archive));
  } finally {
    write.mockRestore();
  }
  expect(fs.readdirSync(archive)).toEqual([basename(folder)]);
  expect(fs.readdirSync(scratch)).toEqual([]);
});

test.each(['missing owner library', 'missing middle template version', 'unreadable request receipt'])(
  'a manual diagnostic snapshot cannot become a recovery point: %s', damage => {
    const { data, root, archive, scratch, db, docs } = fixture();
    if (damage === 'missing owner library') {
      expect(db.prepare('DELETE FROM libraries WHERE owner_id=?').run(owner).changes).toBe(1);
    } else {
      const template = { name: 'Report', markdown: 'Draft' };
      const first = docs.templates.write(owner, null, { ...stamp(), ...template });
      const second = stamp(1);
      docs.templates.write(owner, first.id, { ...second, ...template, markdown: 'Review' });
      docs.templates.write(owner, first.id, { ...stamp(2), ...template, markdown: 'Final' });
      expect(inspectStorage(data, scratch).schema).toBe(16);
      if (damage === 'missing middle template version') {
        expect(db.prepare('DELETE FROM template_versions WHERE id=? AND version=2').run(first.id).changes).toBe(1);
      } else {
        expect(db.prepare("UPDATE tree_requests SET result='{' WHERE request_id=?").run(second.requestId).changes).toBe(1);
      }
    }
    expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const saved = backupStorage(data, archive);
    failure('database', () => inspectStorage(data, scratch));
    failure('database', () => createCheckedBackup(data, archive));
    failure('database', () => rehearseBackup(saved, scratch));
    const target = join(root, 'failed');
    expect(() => restoreStorage(saved, target)).toThrow();
    expect(fs.existsSync(join(target, 'prism.db'))).toBe(false);
    expect(fs.readdirSync(archive)).toEqual([basename(saved)]);
    expect(fs.readdirSync(scratch)).toEqual([]);
  },
);
