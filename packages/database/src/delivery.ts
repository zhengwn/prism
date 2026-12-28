import { createHash } from 'node:crypto';
import type { Database } from './sqlite.js';
import { writer } from './transaction.js';

type FileInfo = { size: number; sha256: string };
type ExportFile = { path: string; sha256: string };
const digest = /^[0-9a-f]{64}$/;

// A newer edit superseded the prepared snapshot before any file could be
// installed. Workers may retry after a successful rollback and cleanup.
export class ExportGenerationChanged extends Error {}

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
    return { generation: Number(header.generation), completedAt: Number(header.completed_at), manifest: header.manifest, files };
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
  // Scan just the owner-visible heads in sibling order. Mutable tree, links
  // and confirmations must be read again even when a revision is cached.
  const documents = db.prepare(`SELECT d.id, d.parent_id, d.current_version, c.confirmed_at, r.source_version, r.reason,
      (SELECT json_group_array(s.source_id ORDER BY s.source_id) FROM document_sources s
        WHERE s.library_id=d.library_id AND s.document_id=d.id) source_ids,
      EXISTS(SELECT 1 FROM revision_citations q WHERE q.library_id=d.library_id
        AND q.document_id=d.id AND q.version=d.current_version) has_citations,
      EXISTS(SELECT 1 FROM attachment_bindings b WHERE b.library_id=d.library_id
        AND b.kind='document' AND b.target_id=d.id AND b.version=d.current_version) has_attachments
    FROM live_documents d
    LEFT JOIN revision_confirmations c ON c.library_id=d.library_id AND c.document_id=d.id AND c.version=d.current_version
    LEFT JOIN revision_restores r ON r.library_id=d.library_id AND r.document_id=d.id AND r.version=d.current_version
    WHERE d.library_id=? ORDER BY d.parent_id,d.seq`);
  const sources = db.prepare(`SELECT s.id, s.current_version, p.title,
      EXISTS(SELECT 1 FROM attachment_bindings b WHERE b.library_id=s.library_id
        AND b.kind='source' AND b.target_id=s.id AND b.version=s.current_version) has_attachments
    FROM sources s CROSS JOIN source_snapshots p
      ON p.library_id=s.library_id AND p.source_id=s.id AND p.version=s.current_version
    WHERE s.library_id=? ORDER BY s.id`);
  const history = db.prepare('SELECT DISTINCT sha256,size FROM attachments ORDER BY sha256');
  const setTarget = db.prepare('UPDATE delivery_state SET target=? WHERE slot=1');
  const remove = db.prepare('DELETE FROM export_ledgers WHERE destination=?');
  const insert = db.prepare('INSERT INTO export_ledgers(destination,generation,completed_at,manifest) VALUES(?,?,?,?)');
  const head = db.prepare('SELECT manifest FROM export_ledgers WHERE destination=?');
  // This token belongs to this connection only. data_version tracks commits on
  // other connections and total_changes() covers writes on this one.
  const version = db.prepare("SELECT data_version || ':' || total_changes() AS stamp FROM pragma_data_version");
  let verified: { destination: string; stamp: string } | undefined;
  const update = db.prepare('UPDATE export_ledgers SET generation=?,completed_at=?,manifest=? WHERE destination=?');
  const removeFile = db.prepare('DELETE FROM export_files WHERE destination=? AND ordinal=?');
  const file = db.prepare('INSERT INTO export_files(destination,ordinal,path,sha256) VALUES(?,?,?,?)');

  function files(): FileInfo[] {
    return history.all().map(row => ({ size: Number(row.size), sha256: String(row.sha256) }));
  }
  return {
    *documentHeads(library: string) {
      for (const row of documents.iterate(library)) yield {
        id: String(row.id), parentId: row.parent_id === null ? null : String(row.parent_id),
        version: Number(row.current_version), hasAttachments: Boolean(row.has_attachments),
        sourceIds: JSON.parse(String(row.source_ids)) as string[], hasCitations: Boolean(row.has_citations),
        ...(row.confirmed_at !== null && { confirmedAt: Number(row.confirmed_at) }),
        ...(row.source_version !== null && { restoredFrom: Number(row.source_version) }),
        ...(row.reason && { restoreReason: String(row.reason) }),
      };
    },
    *sourceHeads(library: string) {
      for (const row of sources.iterate(library)) yield {
        id: String(row.id), title: String(row.title), version: Number(row.current_version),
        hasAttachments: Boolean(row.has_attachments),
      };
    },
    target: () => current().target,
    generation: () => current().generation,
    manifest(destination: string) {
      if (!digest.test(destination)) throw new Error('Invalid export destination.');
      const row = head.get(destination);
      return row && String(row.manifest);
    },
    ledger(destination: string) {
      // Sample before reading so a concurrent write can only force another check.
      const stamp = db.isTransaction ? undefined : String(version.get()!.stamp);
      const result = ledger(destination);
      if (stamp !== undefined && result) verified = { destination, stamp };
      return result;
    },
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
    commit(destination: string, generation: number, files: ExportFile[], publish?: () => void, previous?: ExportFile[] | null) {
      if (!digest.test(destination)) throw new Error('Invalid export destination.');
      const entries = files.map(({ path, sha256 }) => ({ path, sha256 }));
      const hash = manifest(entries);
      const base = previous && manifest(previous);
      // Diff by ordinal outside the lock. Remove all displaced rows first so
      // exchanging two paths never violates either unique constraint.
      const removeOrdinals: number[] = [];
      const insertOrdinals: number[] = [];
      for (let i = 0; i < Math.max(entries.length, previous?.length ?? 0); i++) {
        const before = previous?.[i];
        const after = entries[i];
        if (before && after && before.path === after.path && before.sha256 === after.sha256) continue;
        if (before) removeOrdinals.push(i);
        if (after) insertOrdinals.push(i);
      }
      transaction(() => {
        if (current().generation !== generation) throw new ExportGenerationChanged('Export generation changed.');
        if (base !== undefined && (head.get(destination)?.manifest ?? null) !== base) throw new Error('Export manifest changed.');
        // The header alone cannot attest to rows that the diff will leave in place.
        if (base && (verified?.destination !== destination || verified.stamp !== version.get()!.stamp)) ledger(destination);
        // Preparation happens beforehand. Only the synchronous publication and
        // its completion record share this short lock with content mutations.
        publish?.();
        if (base) {
          update.run(generation, Date.now(), hash, destination);
          for (const i of removeOrdinals) removeFile.run(destination, i);
        } else {
          if (base === undefined) remove.run(destination);
          insert.run(destination, generation, Date.now(), hash);
        }
        for (const i of insertOrdinals) file.run(destination, i, entries[i]!.path, entries[i]!.sha256);
      });
      return hash;
    },
  };
}

export type DeliveryStore = ReturnType<typeof deliveryStore>;
