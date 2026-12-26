import { createHash } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readSync, renameSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { databaseFile, inspectSchema, migrate, schemaVersion } from './schema.js';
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

function verify(db: DatabaseSync) {
  db.exec('PRAGMA trusted_schema = OFF');
  const version = inspectSchema(db);
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok'
      || db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Database integrity check failed.');
  if (version >= 3 && db.prepare(`
    SELECT 1 FROM documents d LEFT JOIN revisions r
      ON d.library_id=r.library_id AND d.id=r.document_id
    GROUP BY d.seq HAVING count(r.version) <> d.current_version OR max(r.version) <> d.current_version
  `).get()) throw new Error('Incomplete revision history.');
  return version;
}

// VACUUM INTO includes committed WAL pages. Keep the snapshot separate from live filenames.
export function backupStorage(directory: string, root = join(directory, 'backups')) {
  const db = new DatabaseSync(databaseFile(directory), { readOnly: true });
  try {
    inspectSchema(db);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const folder = mkdtempSync(join(root, 'prism-' + Date.now() + '-'));
    const file = join(folder, 'snapshot.sqlite');
    db.prepare('VACUUM INTO ?').run(file);
    const copy = new DatabaseSync(file, { readOnly: true });
    try {
      verify(copy);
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
  mkdirSync(destination, { mode: 0o700 });
  const staging = join(destination, 'restoring.sqlite');
  copyFileSync(file, staging, constants.COPYFILE_EXCL);
  if (checksum(staging) !== readFileSync(digest, 'utf8').trim()) throw new Error('Backup checksum mismatch.');
  const db = new DatabaseSync(staging);
  try {
    const version = verify(db);
    db.exec('PRAGMA journal_mode = DELETE');
    if (version >= 2) writer(db)(() => {
      db.exec('DELETE FROM web_sessions; DELETE FROM owner_code');
    });
    verify(db);
  } finally {
    db.close();
  }
  renameSync(staging, join(destination, 'prism.db'));
}

export function upgradeStorage(directory: string) {
  const db = new DatabaseSync(databaseFile(directory));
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
