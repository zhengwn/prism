import { createHash } from 'node:crypto';
import type { Database } from './sqlite.js';
import { writer } from './transaction.js';

type FileInfo = { size: number; sha256: string };
type ExportFile = { path: string; sha256: string };
const digest = /^[0-9a-f]{64}$/;

export function createDeliveryTables(db: Database) {
  db.exec(`
    CREATE TABLE delivery_state (
      slot INTEGER PRIMARY KEY CHECK (slot=1),
      generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
      target TEXT CHECK (target IS NULL OR (length(target)=64 AND target NOT GLOB '*[^0-9a-f]*'))
    ) STRICT;
    INSERT INTO delivery_state(slot,generation,target) VALUES (1,1,NULL);

    CREATE TABLE export_ledgers (
      destination TEXT PRIMARY KEY CHECK (length(destination)=64 AND destination NOT GLOB '*[^0-9a-f]*'),
      generation INTEGER NOT NULL CHECK (generation>0),
      completed_at INTEGER NOT NULL CHECK (completed_at>=0),
      manifest TEXT NOT NULL CHECK (length(manifest)=64 AND manifest NOT GLOB '*[^0-9a-f]*')
    ) STRICT;
    CREATE TABLE export_files (
      destination TEXT NOT NULL REFERENCES export_ledgers(destination) ON DELETE CASCADE,
      ordinal INTEGER NOT NULL CHECK (ordinal>=0),
      path TEXT NOT NULL CHECK (length(path)>0),
      sha256 TEXT NOT NULL CHECK (length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
      PRIMARY KEY (destination, path),
      UNIQUE (destination, ordinal)
    ) STRICT;
  `);

  // The generation is a change detector, not a document revision number.
  // A content revision includes all its Markdown links and metadata. Access
  // changes alone do not affect the owner's plaintext copy.
  const events = {
    revision: 'INSERT ON revisions',
    metadata: 'INSERT ON revision_metadata',
    citation: 'INSERT ON revision_citations',
    snapshot: 'INSERT ON source_snapshots',
    attachment: 'INSERT ON attachment_bindings',
    associate: 'INSERT ON document_sources',
    detach: 'DELETE ON document_sources',
    move: 'UPDATE OF parent_id ON documents WHEN NEW.parent_id IS NOT OLD.parent_id',
    trash: 'INSERT ON trash_batches',
    restore: 'DELETE ON trash_batches',
  };
  for (const [name, event] of Object.entries(events)) {
    db.exec(`CREATE TRIGGER delivery_${name} AFTER ${event} BEGIN
      UPDATE delivery_state SET generation=generation+1 WHERE slot=1;
    END;`);
  }
}

function manifest(files: ExportFile[]) {
  const checksum = createHash('sha256');
  const seen = new Set<string>();
  for (const { path, sha256 } of files) {
    if (!digest.test(sha256) || !path || seen.has(path) || /[\\\p{Cc}\p{Cs}]/u.test(path) || /^[a-z]:/i.test(path)
        || path.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('Invalid export file.');
    }
    seen.add(path);
    checksum.update(JSON.stringify([path, sha256]) + '\n');
  }
  return checksum.digest('hex');
}

function reader(db: Database) {
  const state = db.prepare('SELECT generation,target FROM delivery_state WHERE slot=1');
  const lookup = db.prepare(`SELECT l.generation,l.completed_at,l.manifest,f.ordinal,f.path,f.sha256
    FROM export_ledgers l LEFT JOIN export_files f ON f.destination=l.destination
    WHERE l.destination=? ORDER BY f.ordinal`);
  function current() {
    const row = state.get();
    if (!row || (row.target !== null && !digest.test(String(row.target)))) throw new Error('Invalid delivery state.');
    return { generation: Number(row.generation), target: row.target === null ? null : String(row.target) };
  }
  function ledger(destination: string) {
    if (!digest.test(destination)) throw new Error('Invalid export destination.');
    // One SELECT prevents mixing an old completion marker with a newer manifest.
    const rows = lookup.all(destination);
    const header = rows[0];
    if (!header) return undefined;
    const files = header.path === null ? [] : rows.map((row, i) => {
      if (row.ordinal !== i) throw new Error('Incomplete export ledger.');
      return { path: String(row.path), sha256: String(row.sha256) };
    });
    if (manifest(files) !== header.manifest) throw new Error('Invalid export manifest.');
    return { generation: Number(header.generation), completedAt: Number(header.completed_at), files };
  }
  return { current, ledger };
}

export function verifyDelivery(db: Database) {
  const { current, ledger } = reader(db);
  const { generation } = current();
  for (const row of db.prepare('SELECT destination FROM export_ledgers').iterate()) {
    const previous = ledger(String(row.destination));
    if (!previous || previous.generation > generation) throw new Error('Invalid export generation.');
  }
}

export function resetDelivery(db: Database) {
  // An isolated restore must not reconnect to a remote backend or claim any
  // existing plaintext files as its own.
  db.exec('DELETE FROM export_files; DELETE FROM export_ledgers; UPDATE delivery_state SET target=NULL');
}

export function deliveryStore(db: Database, read: (file: FileInfo, offset: number, length: number) => Uint8Array) {
  const { current, ledger } = reader(db);
  const transaction = writer(db);
  const history = db.prepare('SELECT DISTINCT sha256,size FROM attachments ORDER BY sha256');
  const setTarget = db.prepare('UPDATE delivery_state SET target=? WHERE slot=1');
  const remove = db.prepare('DELETE FROM export_ledgers WHERE destination=?');
  const insert = db.prepare('INSERT INTO export_ledgers(destination,generation,completed_at,manifest) VALUES(?,?,?,?)');
  const file = db.prepare('INSERT INTO export_files(destination,ordinal,path,sha256) VALUES(?,?,?,?)');

  function files(): FileInfo[] {
    return history.all().map(row => ({ size: Number(row.size), sha256: String(row.sha256) }));
  }
  return {
    target: () => current().target,
    generation: () => current().generation,
    ledger,
    read,
    files,
    switchTarget(expected: string | null, target: string | null, copied: FileInfo[]) {
      if (target !== null && !digest.test(target)) throw new Error('Invalid storage fingerprint.');
      transaction(() => {
        if (current().target !== expected) throw new Error('Attachment backend changed.');
        const all = files();
        if (all.length !== copied.length || all.some((item, i) =>
          item.sha256 !== copied[i]?.sha256 || item.size !== copied[i]?.size)) {
          throw new Error('Attachment list changed.');
        }
        setTarget.run(target);
      });
    },
    commit(destination: string, generation: number, files: ExportFile[], publish?: () => void) {
      if (!digest.test(destination)) throw new Error('Invalid export destination.');
      const entries = files.map(({ path, sha256 }) => ({ path, sha256 }));
      const hash = manifest(entries);
      transaction(() => {
        if (current().generation !== generation) throw new Error('Export generation changed.');
        // Preparation happens beforehand. Only the synchronous publication and
        // its completion record share this short lock with content mutations.
        publish?.();
        remove.run(destination);
        insert.run(destination, generation, Date.now(), hash);
        for (const [i, item] of entries.entries()) file.run(destination, i, item.path, item.sha256);
      });
    },
  };
}

export type DeliveryStore = ReturnType<typeof deliveryStore>;
