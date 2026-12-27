import { createHash } from 'node:crypto';
import fs, {
  closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readSync, renameSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Database } from './sqlite.js';
import { databaseFile, inspectSchema, migrate, restoreReservation, schemaVersion } from './schema.js';
import { verifyReferences } from './references.js';
import { verifySources } from './sources.js';
import { copyAttachments, verifyAttachments } from './attachments.js';
import { verifyTrash } from './trash.js';
import { createSearchTables, verifySearch } from './search.js';
import { verifySkills } from './skills.js';
import { resetDelivery, verifyDelivery } from './delivery.js';
import { verifyReviews } from './reviews.js';
import { writer } from './transaction.js';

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

function verify(db: Database) {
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
    verifyAttachments(db);
    verifyTrash(db);
  }
  if (version >= 12) verifySearch(db);
  if (version >= 13) verifySkills(db);
  if (version >= 14) verifyDelivery(db);
  if (version >= 15) verifyReviews(db);
  return version;
}

// VACUUM INTO includes committed WAL pages. Keep the snapshot separate from live filenames.
export function backupStorage(directory: string, root = join(directory, 'backups')) {
  const db = new Database(databaseFile(directory), { readOnly: true });
  try {
    inspectSchema(db);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const folder = mkdtempSync(join(root, 'prism-' + Date.now() + '-'));
    const file = join(folder, 'snapshot.sqlite');
    db.prepare('VACUUM INTO ?').run(file);
    // FTS5's integrity-check command needs write access to this private copy.
    const copy = new Database(file);
    try {
      if (verify(copy) >= 11) copyAttachments(copy, directory, folder);
    } finally {
      copy.close();
    }
    writeFileSync(join(folder, 'sha256'), checksum(file) + '\n', { mode: 0o600, flag: 'wx', flush: true });
    return folder;
  } finally {
    db.close();
  }
}

// Caller must supply a new directory. Never replace a live database or its WAL files.
export function restoreStorage(folder: string, destination: string) {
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
  renameSync(incoming, staging);
  if (checksum(staging) !== readFileSync(digest, 'utf8').trim()) throw new Error('Backup checksum mismatch.');
  const db = new Database(staging);
  try {
    const version = verify(db);
    if (version >= 11) copyAttachments(db, folder, destination);
    db.exec('PRAGMA journal_mode = DELETE');
    if (version >= 2) writer(db)(() => {
      db.exec('DELETE FROM web_sessions; DELETE FROM owner_code');
      if (version >= 6) db.exec('DELETE FROM oauth_records');
      if (version >= 14) resetDelivery(db);
      if (version >= 4) db.prepare(`UPDATE agent_connections SET key_digest=NULL, revoked_at=?
        WHERE revoked_at IS NULL`).run(Date.now());
    });
    verify(db);
  } finally {
    db.close();
  }
  // An unexpected file created after reservation must win. Leave the marker on failure.
  fs.linkSync(staging, join(destination, 'prism.db'));
  fs.unlinkSync(staging);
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
      return snapshot;
    });
  } finally {
    db.close();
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
    db.close();
  }
}
