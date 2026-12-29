import { createHash } from 'node:crypto';
import fs, {
  closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readSync, renameSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Database } from './sqlite.js';
import { authStore } from './auth.js';
import { agentStore } from './agents.js';
import { documentStore } from './documents.js';
import { oauthStore } from './oauth.js';
import { databaseFile, inspectSchema, migrate, restoreReservation, schemaVersion } from './schema.js';
import { verifyReferences } from './references.js';
import { verifySources } from './sources.js';
import { checkAttachments, verifyAttachments } from './attachments.js';
import { verifyTrash } from './trash.js';
import { createSearchTables, verifySearch } from './search.js';
import { verifySkills } from './skills.js';
import { resetDelivery, verifyDelivery } from './delivery.js';
import { verifyReviews } from './reviews.js';
import { snapshot, writer } from './transaction.js';

type Reason = 'database' | 'index' | 'attachments' | 'backup' | 'space';
export class InspectionError extends Error {
  constructor(readonly reason: Reason) {
    super('Inspection failed: ' + reason);
  }
}

// Keep the existing local CLI diagnostics, but never send paths, SQL or content
// through the background job boundary.
type Stage = <T>(reason: Reason, work: () => T) => T;
const manual: Stage = (_, work) => work();
const checked: Stage = (reason, work) => {
  try {
    return work();
  } catch (error) {
    if (error instanceof InspectionError) throw error;
    if (error instanceof Error && (('code' in error && (error.code === 'ENOSPC' || error.code === 'EDQUOT'))
        || ('errcode' in error && error.errcode === 13))) throw new InspectionError('space');
    throw new InspectionError(reason);
  }
};

function regularDirectory(directory: string) {
  const path = resolve(directory);
  const canonical = fs.realpathSync.native(path);
  // macOS exposes the system temporary directories through /var and /tmp.
  const systemAlias = process.platform === 'darwin' && /^\/(tmp|var)(\/|$)/.test(path) && canonical === '/private' + path;
  if ((!systemAlias && canonical !== path) || !lstatSync(canonical).isDirectory()) throw new Error('Invalid directory.');
  return canonical;
}

function inspectionFile(directory: string) {
  const file = databaseFile(regularDirectory(directory));
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const entry = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw new InspectionError('database');
  }
  return file;
}

function directoryIdentity(path: string) {
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isDirectory()) throw new Error('Expected a maintenance directory.');
  return entry.dev + ':' + entry.ino;
}

// A second snapshot can be in the same archive as the one being restored.
// Never use either snapshot (including its attachments) as a working directory.
function outsideSnapshots(directory: string) {
  for (let path = directory; ; path = dirname(path)) {
    if (lstatSync(join(path, 'snapshot.sqlite'), { throwIfNoEntry: false })
        && lstatSync(join(path, 'sha256'), { throwIfNoEntry: false })) throw new InspectionError('backup');
    if (path === dirname(path)) return;
  }
}

function manualBackupRoot(root: string) {
  const path = resolve(root);
  let existing = path;
  while (!lstatSync(existing, { throwIfNoEntry: false })) existing = dirname(existing);
  // Check before mkdir so a rejected nested path leaves no intermediate directory.
  outsideSnapshots(fs.realpathSync.native(existing));
  mkdirSync(path, { recursive: true, mode: 0o700 });
  // Manual and pre-upgrade commands must print a path the strict restore
  // and rehearsal commands can use even if the operator supplied an alias.
  return fs.realpathSync.native(path);
}

type ScratchGuard = { own(path: string): void; check(): void; seal(): void };

function scratch<T>(parent: string, work: (directory: string, guard: ScratchGuard) => T) {
  const root = regularDirectory(parent);
  outsideSnapshots(root);
  const parentId = directoryIdentity(root);
  const temp = fs.mkdtempDisposableSync(join(root, 'prism-check-'));
  const tempId = directoryIdentity(temp.path);
  let sealed = false;
  let child: { path: string; id: string } | undefined;
  function checkRoot() {
    if (regularDirectory(root) !== root || directoryIdentity(root) !== parentId || directoryIdentity(temp.path) !== tempId) {
      throw new Error('Inspection directory changed.');
    }
  }
  const guard: ScratchGuard = {
    own(path) { child = { path, id: directoryIdentity(path) }; },
    check() {
      checkRoot();
      if (child && directoryIdentity(child.path) !== child.id) throw new Error('Maintenance directory changed.');
    },
    // After publication begins the complete backup might be moved or
    // substituted. Only remove the empty staging area, never its contents.
    seal() { sealed = true; },
  };
  try {
    return work(temp.path, guard);
  } finally {
    if (sealed) {
      checkRoot();
      if (!fs.readdirSync(temp.path).length) fs.rmdirSync(temp.path);
    } else {
      guard.check();
      temp.remove();
    }
  }
}

function checksum(file: string) {
  const hash = createHash('sha256');
  const fd = openSync(file, 'r');
  try {
    const block = Buffer.alloc(65536);
    let length: number;
    while ((length = readSync(fd, block)) > 0) hash.update(block.subarray(0, length));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

function serviceObjects(db: Database) {
  return new Set(db.prepare(`SELECT type, name, tbl_name FROM sqlite_schema
    WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB 'search_fts_*'`).all()
    .map(row => JSON.stringify([row.type, row.name, row.tbl_name])));
}

function tableLayout(db: Database, tables: string[]) {
  const columns = db.prepare(`SELECT name, type, "notnull", dflt_value, pk, hidden
    FROM pragma_table_xinfo(?, 'main') ORDER BY cid`);
  return JSON.stringify(tables.map(name => columns.all(name)));
}

function expectedObjects() {
  // Derive the required objects from the actual migrations. Extra local
  // objects and SQLite's private FTS tables can vary between installations.
  const reference = new Database(':memory:');
  try {
    migrate(reference, 0);
    const tables = reference.prepare(`SELECT name FROM sqlite_schema WHERE type='table'
      AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'search_fts_*' ORDER BY name`).all().map(row => String(row.name));
    return { objects: serviceObjects(reference), tables, columns: tableLayout(reference, tables) };
  } finally {
    reference.close();
  }
}

let required: ReturnType<typeof expectedObjects> | undefined;
function verifyRecovery(db: Database) {
  // integrity_check cannot tell that a permission trigger is missing. Preparing
  // the service's statements also catches unusable columns and views. This
  // runs on private copies or inside the offline upgrade transaction.
  const actual = serviceObjects(db);
  const expected = required ??= expectedObjects();
  for (const key of expected.objects) {
    if (!actual.has(key)) throw new InspectionError('database');
  }
  // Some writes are prepared lazily. A table with the right name can
  // still prevent issuing a setup code or saving a new document.
  if (tableLayout(db, expected.tables) !== expected.columns) throw new InspectionError('database');
  if (db.prepare('SELECT 1 FROM users u LEFT JOIN libraries l ON l.owner_id=u.id WHERE l.id IS NULL LIMIT 1').get()
      || db.prepare('SELECT 1 FROM template_versions GROUP BY library_id,id HAVING count(*)<>max(version) LIMIT 1').get()
      || db.prepare("SELECT 1 FROM tree_requests WHERE NOT json_valid(result) OR json_type(result)<>'object' LIMIT 1").get()) {
    throw new InspectionError('database');
  }
  authStore(db);
  agentStore(db);
  oauthStore(db);
  documentStore(db);
}

function verify(db: Database, stage: Stage = manual) {
  db.exec('PRAGMA trusted_schema = OFF');
  const version = inspectSchema(db);
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok'
      || db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Database integrity check failed.');
  if (version >= 3 && db.prepare(`
    SELECT 1 FROM documents d LEFT JOIN revisions r
      ON d.library_id=r.library_id AND d.id=r.document_id
    GROUP BY d.seq HAVING count(r.version) <> d.current_version OR max(r.version) <> d.current_version
  `).get()) throw new Error('Incomplete revision history.');
  // A cycle can satisfy every parent foreign key, but no node in it is reachable from a root.
  if (version >= 3 && db.prepare(`
    WITH RECURSIVE reachable(library_id, id) AS (
      SELECT library_id, id FROM documents WHERE parent_id IS NULL
      UNION
      SELECT d.library_id, d.id FROM reachable p JOIN documents d
        ON d.library_id=p.library_id AND d.parent_id=p.id
    )
    SELECT 1 WHERE (SELECT count(*) FROM reachable) <> (SELECT count(*) FROM documents)
  `).get()) throw new Error('Invalid document hierarchy.');
  if (version >= 7 && db.prepare(`
    SELECT 1 FROM revision_restores h
    JOIN revisions r ON r.library_id=h.library_id AND r.document_id=h.document_id AND r.version=h.version
    JOIN revisions s ON s.library_id=h.library_id AND s.document_id=h.document_id AND s.version=h.source_version
    WHERE r.title<>s.title OR r.markdown<>s.markdown LIMIT 1
  `).get()) throw new Error('Restored revision does not match its source.');
  if (version >= 9) verifyReferences(db);
  if (version >= 10 && db.prepare(`
    SELECT 1 FROM revision_restores h
    LEFT JOIN revision_metadata m ON m.library_id=h.library_id AND m.document_id=h.document_id AND m.version=h.version
    LEFT JOIN revision_metadata s ON s.library_id=h.library_id AND s.document_id=h.document_id AND s.version=h.source_version
    WHERE m.tags IS NOT s.tags OR m.properties IS NOT s.properties OR m.template_id IS NOT s.template_id
      OR m.template_version IS NOT s.template_version LIMIT 1
  `).get()) throw new Error('Restored metadata does not match its source.');
  if (version >= 11) {
    verifySources(db);
    stage('attachments', () => verifyAttachments(db, version));
    verifyTrash(db);
  }
  if (version >= 12) stage('index', () => verifySearch(db));
  if (version >= 13) verifySkills(db);
  if (version >= 14) verifyDelivery(db);
  if (version >= 15) verifyReviews(db);
  if (stage === checked && version === schemaVersion) verifyRecovery(db);
  return version;
}

function readStorage<T>(directory: string, stage: Stage, work: (db: Database) => T) {
  const db = stage('database', () => new Database(
    stage === manual ? databaseFile(directory) : inspectionFile(directory), { readOnly: true }));
  try {
    if (stage !== manual) db.exec('PRAGMA trusted_schema = OFF');
    return work(db);
  } finally {
    db.close();
  }
}

// Report the current logical database size, including committed WAL pages.
export function storageFootprint(directory: string) {
  return checked('database', () => readStorage(directory, checked, db => snapshot(db)(() => {
    const schema = inspectSchema(db);
    const databaseBytes = Number(db.prepare('PRAGMA page_count').get()?.page_count)
      * Number(db.prepare('PRAGMA page_size').get()?.page_size);
    if (!Number.isSafeInteger(databaseBytes) || databaseBytes < 1) throw new InspectionError('database');
    const totals = schema < 11 ? undefined : db.prepare(`
      SELECT count(*) AS files, sum(size) AS bytes FROM (SELECT DISTINCT sha256, size FROM attachments)
    `).get();
    return { schema, databaseBytes, files: Number(totals?.files ?? 0), bytes: Number(totals?.bytes ?? 0) };
  })));
}

function inspectContents(db: Database, directory: string, stage: Stage, destination?: string) {
  const schema = stage('database', () => verify(db, stage));
  const stats = schema < 11 ? { files: 0, bytes: 0 }
    : stage('attachments', () => checkAttachments(db, directory, destination));
  return { schema, ...stats };
}

// VACUUM INTO sees committed WAL pages. FTS5's integrity-check requires a
// writable database, so only run it on the private copy.
function saveSnapshot(db: Database, directory: string, file: string, stage: Stage, destination?: string) {
  // VACUUM INTO accepts an empty file. Reserve it privately before SQLite
  // writes any pages instead of inheriting the process's default file mode.
  closeSync(openSync(file, 'wx', 0o600));
  db.prepare('VACUUM INTO ?').run(file);
  const copy = new Database(file);
  try {
    return inspectContents(copy, directory, stage, destination);
  } finally {
    copy.close();
  }
}

export function inspectStorage(directory: string, scratchRoot = tmpdir()) {
  return checked('database', () => readStorage(directory, checked, db => {
    inspectSchema(db);
    // VACUUM can rebuild secondary indexes. Check the live B-trees first.
    if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new InspectionError('database');
    return scratch(scratchRoot, dir => saveSnapshot(db, directory, join(dir, 'inspection.sqlite'), checked));
  }));
}

function backup(directory: string, root: string, stage: Stage, guard?: ScratchGuard) {
  return readStorage(directory, stage, db => {
    stage('database', () => inspectSchema(db));
    const parent = stage === manual ? manualBackupRoot(root) : root;
    const folder = mkdtempSync(join(parent, 'prism-' + Date.now() + '-'));
    guard?.own(folder);
    const file = join(folder, 'snapshot.sqlite');
    const inspection = saveSnapshot(db, directory, file, stage, folder);
    writeFileSync(join(folder, 'sha256'), checksum(file) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    return { folder, inspection };
  });
}

function syncPath(path: string, directory = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (directory ? constants.O_DIRECTORY : 0));
  try { fs.fsyncSync(fd); } finally { closeSync(fd); }
}

export function backupStorage(directory: string, root = join(directory, 'backups')) {
  return backup(directory, root, manual).folder;
}

export function createCheckedBackup(directory: string, root: string,
    beforePublish?: (folder: string, inspection: ReturnType<typeof inspectContents>) => void) {
  return checked('backup', () => {
    const parent = regularDirectory(root);
    // Only expose a complete, checksummed directory. Abort leaves the rest of
    // the backup root untouched, including any existing manual snapshots.
    return scratch(parent, (dir, guard) => {
      const { folder, inspection } = backup(directory, dir, checked, guard);
      guard.seal();
      guard.check();
      // Synchronize the files and the published directory entry before this
      // copy can become the retained replacement for an earlier backup.
      syncPath(join(folder, 'snapshot.sqlite'));
      syncPath(folder, true);
      beforePublish?.(folder, inspection);
      guard.check();
      const target = join(parent, basename(folder));
      if (lstatSync(target, { throwIfNoEntry: false })) throw new InspectionError('backup');
      renameSync(folder, target);
      syncPath(parent, true);
      return target;
    });
  });
}

// Never reserve a target in the source backup or replace a live database.
export function restoreStorage(folder: string, destination: string) {
  // Use the same path for validation, reservation, mkdir and publication.
  const target = resolve(destination);
  outsideSnapshots(regularDirectory(dirname(target)));
  restore(regularDirectory(folder), target, manual);
}

function restore(folder: string, destination: string, stage: Stage, guard?: ScratchGuard) {
  const file = join(folder, 'snapshot.sqlite');
  const digest = join(folder, 'sha256');
  if (!lstatSync(file).isFile() || !lstatSync(digest).isFile() || lstatSync(digest).size !== 65) {
    throw new Error('Invalid backup files.');
  }
  if (lstatSync(destination, { throwIfNoEntry: false })) throw new Error('Restore destination already exists.');
  const reservation = restoreReservation(destination);
  mkdirSync(reservation, { mode: 0o700 });
  try {
    mkdirSync(destination, { mode: 0o700 });
    guard?.own(destination);
  } catch (error) {
    fs.rmdirSync(reservation);
    throw error;
  }
  const staging = join(destination, 'restoring.sqlite');
  // Keep the reservation if even the marker cannot be created (e.g. ENOSPC).
  // copyFileSync can unlink its destination on failure, so copy to a separate file.
  fs.writeFileSync(staging, '', { mode: 0o600, flag: 'wx', flush: true });
  fs.rmdirSync(reservation);
  const incoming = join(destination, 'incoming.sqlite');
  fs.copyFileSync(file, incoming, constants.COPYFILE_EXCL);
  // copyFileSync preserves the export's mode, including read-only archives.
  // Only change the isolated copy, before SQLite writes to it or creates journals.
  const fd = openSync(incoming, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const copy = fs.fstatSync(fd);
    if (!copy.isFile() || copy.nlink !== 1) throw new Error('Invalid restore copy.');
    fs.fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  renameSync(incoming, staging);
  if (checksum(staging) + '\n' !== readFileSync(digest, 'utf8')) throw new Error('Backup checksum mismatch.');
  const db = new Database(staging);
  try {
    const { schema: version } = inspectContents(db, folder, stage, destination);
    // Manual backup may preserve a damaged instance for diagnosis, but
    // restoring it must meet the same readiness checks as a rehearsal.
    if (stage === manual && version === schemaVersion) verifyRecovery(db);
    db.exec('PRAGMA journal_mode = DELETE');
    if (version >= 2) writer(db)(() => {
      db.exec('DELETE FROM web_sessions; DELETE FROM owner_code');
      if (version >= 6) db.exec('DELETE FROM oauth_records');
      if (version >= 14) resetDelivery(db);
      if (version >= 4) db.prepare(`UPDATE agent_connections SET key_digest=NULL, revoked_at=?
        WHERE revoked_at IS NULL`).run(Date.now());
    });
    verify(db, stage);
  } finally {
    if (db.isOpen) db.close();
  }
  // An unexpected file created after reservation must win. Leave the marker on failure.
  guard?.check();
  fs.linkSync(staging, join(destination, 'prism.db'));
  guard?.check();
  fs.unlinkSync(staging);
}

export function rehearseBackup(folder: string, scratchRoot = tmpdir()) {
  return checked('backup', () => {
    const source = regularDirectory(folder);
    return scratch(scratchRoot, (dir, guard) => {
      const target = join(dir, 'restored');
      restore(source, target, checked, guard);
      guard.check();
      // Reopen the published database and read the restored files, without
      // enabling WAL, building an app or upgrading an earlier service schema.
      const db = new Database(databaseFile(target));
      try {
        const result = inspectContents(db, target, checked);
        const { schema } = result;
        if ((schema >= 2 && db.prepare('SELECT 1 FROM web_sessions UNION ALL SELECT 1 FROM owner_code LIMIT 1').get())
            || (schema >= 4 && db.prepare('SELECT 1 FROM agent_connections WHERE revoked_at IS NULL OR key_digest IS NOT NULL LIMIT 1').get())
            || (schema >= 6 && db.prepare('SELECT 1 FROM oauth_records LIMIT 1').get())
            || (schema >= 14 && db.prepare('SELECT 1 FROM delivery_state WHERE target IS NOT NULL UNION ALL SELECT 1 FROM export_ledgers LIMIT 1').get())) {
          throw new InspectionError('backup');
        }
        return result;
      } finally {
        db.close();
      }
    });
  });
}

export function upgradeStorage(directory: string) {
  const db = new Database(databaseFile(directory));
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
    return writer(db)(() => {
      const version = inspectSchema(db);
      if (version === schemaVersion) return undefined;
      const snapshot = backupStorage(directory);
      migrate(db, version);
      verify(db);
      verifyRecovery(db);
      return snapshot;
    });
  } finally {
    if (db.isOpen) db.close();
  }
}

// Stop the service first. Only derived data is rebuilt, without contacting a model.
export function rebuildSearchIndex(directory: string) {
  const db = new Database(databaseFile(directory));
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000');
    writer(db)(() => {
      if (inspectSchema(db) !== schemaVersion) throw new Error('Upgrade the database before rebuilding search.');
      db.exec('DROP TABLE IF EXISTS search_fts; DROP TABLE IF EXISTS search_rows; DROP TABLE IF EXISTS embedding_cache');
      createSearchTables(db);
      verifySearch(db);
    });
  } finally {
    if (db.isOpen) db.close();
  }
}
