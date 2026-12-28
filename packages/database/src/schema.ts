import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { Database } from './sqlite.js';
import { createAuthTables } from './auth.js';
import { createAgentTables } from './agents.js';
import { createDocumentTables, createRevisionRestores } from './documents.js';
import { createOAuthTables } from './oauth.js';
import { createTemplateTables } from './templates.js';
import { createTreeTables } from './tree.js';
import { createReferenceTables } from './references.js';
import { createSourceTables } from './sources.js';
import { createAttachmentRemovals, createAttachmentTables } from './attachments.js';
import { createTrashTables } from './trash.js';
import { createSearchTables } from './search.js';
import { createSkillTables } from './skills.js';
import { createDeliveryTables } from './delivery.js';
import { createReviewTables } from './reviews.js';

const applicationId = 0x5052534d; // PRSM
export const schemaVersion = 16;

// A restore reserves the name before it can create a marker inside the destination.
// Use a bounded sibling name, including on case-insensitive and normalizing volumes.
export function restoreReservation(directory: string) {
  const path = resolve(directory);
  const key = createHash('sha256').update(basename(path).normalize('NFC').toLowerCase()).digest('hex');
  return join(dirname(path), '.prism-restoring-' + key);
}

export function assertNotRestoring(directory: string) {
  // The folded reservation protects creation only. On case-sensitive volumes
  // a sibling can share that reservation with a different, established library.
  // Always check the in-directory marker, including after publication via link().
  const existing = lstatSync(join(directory, 'prism.db'), { throwIfNoEntry: false });
  if ((!existing && lstatSync(restoreReservation(directory), { throwIfNoEntry: false }))
      || lstatSync(join(directory, 'restoring.sqlite'), { throwIfNoEntry: false })) {
    throw new Error('Incomplete restore directory.');
  }
}

export function databaseFile(directory: string, required = true) {
  assertNotRestoring(directory);
  const file = join(directory, 'prism.db');
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (existsSync(join(directory, 'data.db')) || (entry && !entry.isFile())) {
    throw new Error('Use a dedicated Prism server data directory, separate from desktop data.');
  }
  if (required && !entry) throw new Error('Service database does not exist.');
  if (entry?.size === 0) throw new Error('Existing service database is empty. Check the data directory before continuing.');
  if (!entry && ['snapshot.sqlite', 'sha256', 'incoming.sqlite', 'prism.db-wal', 'prism.db-shm', 'prism.db-journal',
    'attachments', 'backups', 'automatic-backups', 'maintenance.sqlite', 'maintenance.sqlite-journal',
    'maintenance.sqlite-wal', 'maintenance.sqlite-shm'].some(name => lstatSync(join(directory, name), { throwIfNoEntry: false }))) {
    throw new Error('Backup or incomplete Prism instance. Restore to a new directory before starting.');
  }
  return file;
}

export function inspectSchema(db: Database, allowEmpty = false) {
  const id = db.prepare('PRAGMA application_id').get()?.application_id;
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  if (allowEmpty && id === 0 && version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
    return 0;
  }
  if (id !== applicationId || typeof version !== 'number' || version < 1 || version > schemaVersion) {
    throw new Error('Unrecognized Prism server database or unsupported schema. Refusing to migrate.');
  }
  const history = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all();
  if (history.length !== version || history.some((row, i) => row.version !== i + 1)) {
    throw new Error('Inconsistent Prism schema migration history.');
  }
  return version;
}

export function migrate(db: Database, from: number) {
  if (from === 0) {
    db.exec(`CREATE TABLE schema_migrations (
      version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    PRAGMA application_id = ${applicationId};
    INSERT INTO schema_migrations(version) VALUES (1)`);
  }
  if (from < 2) {
    createAuthTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (2)');
  }
  if (from < 3) {
    createDocumentTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (3)');
  }
  if (from < 4) {
    createAgentTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (4)');
  }
  if (from < 5) {
    db.exec(`ALTER TABLE agent_connections ADD COLUMN oauth_client_id TEXT
      CHECK (oauth_client_id IS NULL OR length(oauth_client_id) > 0);
      INSERT INTO schema_migrations(version) VALUES (5)`);
  }
  if (from < 6) {
    createOAuthTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (6)');
  }
  if (from < 7) {
    createRevisionRestores(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (7)');
  }
  if (from < 8) {
    createTreeTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (8)');
  }
  if (from < 9) {
    createReferenceTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (9)');
  }
  if (from < 10) {
    createTemplateTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (10)');
  }
  if (from < 11) {
    createSourceTables(db);
    createAttachmentTables(db);
    createTrashTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (11)');
  }
  if (from < 12) {
    createSearchTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (12)');
  }
  if (from < 13) {
    createSkillTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (13)');
  }
  if (from < 14) {
    createDeliveryTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (14)');
  }
  if (from < 15) {
    createReviewTables(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (15)');
  }
  if (from < 16) {
    createAttachmentRemovals(db);
    db.exec('INSERT INTO schema_migrations(version) VALUES (16)');
  }
  db.exec(`PRAGMA user_version = ${schemaVersion}`);
}
