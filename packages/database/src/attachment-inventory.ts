import fs from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { AttachmentInventory, AttachmentUse, StorageAmount } from '@prism/contracts';
import type { Database } from './sqlite.js';

const digest = /^[0-9a-f]{64}$/;
const upload = /^\.upload-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function add(amount: StorageAmount, size: number) {
  amount.files++;
  amount.bytes += size;
}

// Inventory reads metadata only. Unknown names and links are never treated as valid replicas.
function localObjects(directory: string | undefined, staging: StorageAmount) {
  const objects = new Map<string, number>();
  if (!directory) return objects;
  try {
    if (!fs.lstatSync(directory).isDirectory()) throw new Error();
    const root = join(directory, 'attachments');
    const folder = fs.lstatSync(root, { throwIfNoEntry: false });
    if (!folder) return objects;
    if (!folder.isDirectory()) throw new Error();
    for (const name of fs.readdirSync(root)) {
      const staged = upload.test(name);
      if (!staged && !digest.test(name)) continue;
      const file = fs.lstatSync(join(root, name), { throwIfNoEntry: false });
      if (!file?.isFile() || file.nlink !== 1) continue;
      if (staged) add(staging, file.size);
      else objects.set(name, file.size);
    }
    return objects;
  } catch {
    throw new Error('Attachment storage unavailable.');
  }
}

// A restored copy can keep the same library ID at the same pathname. Bind the
// worker to the database opened by this service, even if a volume is replaced.
export function databaseIdentity(file: string) {
  const entry = fs.lstatSync(file, { bigint: true });
  if (!entry.isFile()) throw new Error('Attachment storage unavailable.');
  return entry.dev + ':' + entry.ino;
}

function scanFiles(directory: string, file: string, identity: string, library: string) {
  return new Promise<AttachmentInventory>((resolve, reject) => {
    // Both the source tests and the built service launch the compiled worker.
    const worker = new Worker(new URL('../dist/attachment-inventory-worker.js', import.meta.url), {
      workerData: { directory, file, identity, library }, env: {}, execArgv: [],
    });
    let result: AttachmentInventory | undefined;
    worker.once('message', (data: AttachmentInventory) => { result = data; });
    worker.once('error', () => { /* Report the ensuing exit without exposing internal paths. */ });
    worker.once('exit', code => {
      if (code === 0 && result) resolve(result);
      else reject();
    });
  }).catch(() => { throw new Error('Attachment storage unavailable.'); });
}

export function attachmentInventory(db: Database, directory?: string) {
  const location = db.location();
  const identity = location && databaseIdentity(location);
  const generation = db.prepare('SELECT generation FROM delivery_state WHERE slot=1');
  const pending = new Map<string, {
    version: number; task: Promise<AttachmentInventory>; next?: Promise<AttachmentInventory>;
  }>();
  // Only probe the current binding of each logical file. Earlier revisions
  // retain removed files. Foreign digests only exclude objects from the unbound set.
  const bound = db.prepare(`SELECT a.sha256, max(CASE WHEN a.library_id=$library THEN a.size END) AS size,
      max(t.document_id IS NOT NULL) AS trashed,
      max(b.attachment_id IS NOT NULL AND t.document_id IS NULL) AS active
    FROM attachments a
    LEFT JOIN documents d ON a.library_id=$library AND a.kind='document' AND d.library_id=a.library_id AND d.id=a.target_id
    LEFT JOIN sources s ON a.library_id=$library AND a.kind='source' AND s.library_id=a.library_id AND s.id=a.target_id
    LEFT JOIN trash_members t ON t.library_id=d.library_id AND t.document_id=d.id
    LEFT JOIN attachment_bindings b ON b.library_id=a.library_id AND b.kind=a.kind AND b.target_id=a.target_id
      AND b.version=coalesce(d.current_version,s.current_version) AND b.attachment_id=a.id
    GROUP BY a.sha256`);
  const lookup = db.prepare('SELECT sha256 FROM attachments WHERE library_id=? AND id=?');
  // Select only the next page of sequences using the two covering indexes.
  // Looking up titles earlier also reads revisions that fall outside the page.
  const locations = db.prepare(`WITH picks AS MATERIALIZED (
      SELECT b.seq FROM attachments a CROSS JOIN attachment_bindings b
        ON b.library_id=a.library_id AND b.attachment_id=a.id
      WHERE a.library_id=? AND a.sha256=? AND b.seq>? ORDER BY b.seq LIMIT ?
    )
    SELECT b.seq, b.kind, b.target_id, b.version, b.attachment_id, a.name,
      coalesce(r.title,p.title) AS title, t.document_id IS NOT NULL AS trashed,
      b.version=coalesce(d.current_version,s.current_version) AS current
    FROM picks CROSS JOIN attachment_bindings b ON b.seq=picks.seq
    CROSS JOIN attachments a ON a.library_id=b.library_id AND a.id=b.attachment_id
      AND a.kind=b.kind AND a.target_id=b.target_id
    LEFT JOIN documents d ON d.library_id=b.library_id AND d.id=b.document_id
    LEFT JOIN sources s ON s.library_id=b.library_id AND s.id=b.source_id
    LEFT JOIN trash_members t ON t.library_id=b.library_id AND t.document_id=b.document_id
    LEFT JOIN revisions r ON r.library_id=b.library_id AND r.document_id=b.document_id AND r.version=b.version
    LEFT JOIN source_snapshots p ON p.library_id=b.library_id AND p.source_id=b.source_id AND p.version=b.version
    ORDER BY b.seq`);

  function summary(library: string): AttachmentInventory {
    const result: AttachmentInventory = {
      active: { files: 0, bytes: 0 }, trash: { files: 0, bytes: 0 }, history: { files: 0, bytes: 0 },
      unbound: { files: 0, bytes: 0 }, staging: { files: 0, bytes: 0 }, missing: { files: 0, bytes: 0 },
    };
    const objects = localObjects(directory, result.staging);
    for (const row of bound.iterate({ library })) {
      const key = String(row.sha256);
      if (row.size !== null) {
        const size = Number(row.size);
        add(row.active ? result.active : row.trashed ? result.trash : result.history, size);
        if (objects.get(key) !== size) add(result.missing, size);
      }
      objects.delete(key);
    }
    for (const size of objects.values()) add(result.unbound, size);
    return result;
  }

  function scan(library: string): Promise<AttachmentInventory> {
    if (!db.isOpen) return Promise.reject(new Error('Attachment storage unavailable.'));
    if (!location) return new Promise(resolve => resolve(summary(library)));
    if (!directory || !identity) return Promise.reject(new Error('Attachment storage unavailable.'));
    const version = Number(generation.get()?.generation);
    const active = pending.get(library);
    if (active) {
      if (active.version === version) return active.task;
      // A refresh after a commit must not reuse an older snapshot. Collapse
      // all such refreshes into one follow-up instead of spawning more workers.
      const again = () => scan(library);
      return active.next ??= active.task.then(again, again);
    }
    const task = scanFiles(directory, location, identity, library).finally(() => pending.delete(library));
    pending.set(library, { version, task });
    return task;
  }

  return {
    summary,
    scan,
    uses(library: string, attachmentId: string, after: number, limit: number): AttachmentUse[] | undefined {
      const file = lookup.get(library, attachmentId);
      if (!file) return undefined;
      return locations.all(library, String(file.sha256), after, limit).map(row => {
        if (row.kind !== 'document' && row.kind !== 'source') throw new Error('Invalid attachment kind');
        return {
          seq: Number(row.seq), kind: row.kind, targetId: String(row.target_id), title: String(row.title),
          version: Number(row.version), state: row.trashed ? 'trash' : row.current ? 'active' : 'history',
          attachmentId: String(row.attachment_id), name: String(row.name),
        };
      });
    },
  };
}
