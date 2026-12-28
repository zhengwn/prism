import { createHash } from 'node:crypto';
import fs, { constants } from 'node:fs';
import { join } from 'node:path';
import type { SQLOutputValue } from 'node:sqlite';
import { sourceLimits, type Attachment } from '@prism/contracts';
import type { Database } from './sqlite.js';

type Kind = 'source' | 'document';
type BlobInfo = Pick<Attachment, 'size' | 'sha256'>;

export function createAttachmentTables(db: Database) {
  db.exec(`
    CREATE TABLE attachments (
      library_id TEXT NOT NULL,
      id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('document', 'source')),
      target_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      name TEXT NOT NULL CHECK (length(name) > 0),
      size INTEGER NOT NULL CHECK (size BETWEEN 0 AND 9007199254740991),
      sha256 TEXT NOT NULL CHECK (length(sha256)=64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
      PRIMARY KEY (library_id, id),
      UNIQUE (library_id, kind, target_id, id),
      FOREIGN KEY (library_id, kind, target_id, version, id)
        REFERENCES attachment_bindings(library_id, kind, target_id, version, attachment_id)
    ) STRICT;
    CREATE TABLE attachment_bindings (
      seq INTEGER PRIMARY KEY,
      library_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('document', 'source')),
      target_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      attachment_id TEXT NOT NULL,
      document_id TEXT AS (CASE WHEN kind='document' THEN target_id END),
      source_id TEXT AS (CASE WHEN kind='source' THEN target_id END),
      UNIQUE (library_id, kind, target_id, version, attachment_id),
      FOREIGN KEY (library_id, kind, target_id, attachment_id)
        REFERENCES attachments(library_id, kind, target_id, id),
      FOREIGN KEY (library_id, document_id, version)
        REFERENCES revisions(library_id, document_id, version),
      FOREIGN KEY (library_id, source_id, version)
        REFERENCES source_snapshots(library_id, source_id, version)
    ) STRICT;
    CREATE TRIGGER attachment_origin AFTER INSERT ON attachments BEGIN
      INSERT INTO attachment_bindings(library_id, kind, target_id, version, attachment_id)
        VALUES (NEW.library_id, NEW.kind, NEW.target_id, NEW.version, NEW.id);
    END;
  `);
}

export function createAttachmentRemovals(db: Database) {
  db.exec(`
    CREATE INDEX attachments_by_content ON attachments(library_id,sha256,id);
    CREATE INDEX bindings_by_attachment ON attachment_bindings(library_id,attachment_id,seq);
    CREATE TABLE attachment_removals (
      library_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('document', 'source')),
      target_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 1),
      attachment_id TEXT NOT NULL,
      prior_version INTEGER AS (version-1),
      document_id TEXT AS (CASE WHEN kind='document' THEN target_id END),
      source_id TEXT AS (CASE WHEN kind='source' THEN target_id END),
      PRIMARY KEY (library_id, kind, target_id, version, attachment_id),
      FOREIGN KEY (library_id, kind, target_id, prior_version, attachment_id)
        REFERENCES attachment_bindings(library_id, kind, target_id, version, attachment_id),
      FOREIGN KEY (library_id, document_id, version)
        REFERENCES revisions(library_id, document_id, version),
      FOREIGN KEY (library_id, source_id, version)
        REFERENCES source_snapshots(library_id, source_id, version)
    ) STRICT;
  `);
}

// For each ID, the prior binding plus any new file must equal the current
// binding plus any explicit removal. Restores copy the chosen revision exactly.
export function verifyAttachments(db: Database, version: number) {
  // Use the same whitespace as String.trim() in the writer. SQLite's default
  // trim only removes ASCII spaces, so tabs or line breaks could hide an empty snapshot.
  const whitespace = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a'
    + '\u2028\u2029\u202f\u205f\u3000\ufeff';
  if (db.prepare(`
    SELECT 1 FROM source_snapshots p
    WHERE trim(p.url,$whitespace)='' AND trim(p.text,$whitespace)='' AND NOT EXISTS (
      SELECT 1 FROM attachment_bindings b WHERE b.library_id=p.library_id AND b.kind='source'
        AND b.target_id=p.source_id AND b.version=p.version
    ) LIMIT 1
  `).get({ whitespace })) throw new Error('Invalid attachment history.');
  // Since schema 11, every revision preserves the original binding order and
  // appends new IDs last. Restores preserve that order even across removals.
  if (db.prepare(`
    SELECT 1 FROM (
      SELECT b.seq, origin.seq AS initial, lag(origin.seq) OVER revision AS prior, row_number() OVER revision AS ordinal
      FROM attachment_bindings b
      JOIN attachments a ON a.library_id=b.library_id AND a.id=b.attachment_id
      JOIN attachment_bindings origin ON origin.library_id=a.library_id AND origin.kind=a.kind
        AND origin.target_id=a.target_id AND origin.version=a.version AND origin.attachment_id=a.id
      WINDOW revision AS (PARTITION BY b.library_id,b.kind,b.target_id,b.version ORDER BY b.seq)
    ) WHERE ordinal>? OR seq NOT BETWEEN 1 AND ? OR initial>seq OR initial<prior LIMIT 1
  `).get(sourceLimits.files, Number.MAX_SAFE_INTEGER)) throw new Error('Invalid attachment history.');
  if (version >= 16 && db.prepare(`
    SELECT 1 FROM attachment_removals a JOIN revision_restores h
      ON a.library_id=h.library_id AND a.target_id=h.document_id AND a.version=h.version
    WHERE a.kind='document' LIMIT 1
  `).get()) throw new Error('Invalid attachment history.');
  const removals = version >= 16 ? `
      UNION ALL
      SELECT library_id, kind, target_id, version, attachment_id, -1 FROM attachment_removals` : '';
  const mismatch = db.prepare(`
    WITH history(library_id, kind, target_id, version, prior) AS (
      SELECT r.library_id, 'document', r.document_id, r.version, coalesce(h.source_version, r.version-1)
        FROM revisions r LEFT JOIN revision_restores h
        ON h.library_id=r.library_id AND h.document_id=r.document_id AND h.version=r.version
      UNION ALL
      SELECT library_id, 'source', source_id, version, version-1 FROM source_snapshots
    ), balance(library_id, kind, target_id, version, attachment_id, delta) AS (
      SELECT library_id, kind, target_id, version, attachment_id, -1 FROM attachment_bindings
      ${removals}
      UNION ALL
      SELECT a.library_id, a.kind, a.target_id, a.version, a.id, 1 FROM attachments a
      WHERE a.kind='source' OR NOT EXISTS (
        SELECT 1 FROM revision_restores h WHERE h.library_id=a.library_id
          AND h.document_id=a.target_id AND h.version=a.version
      )
      UNION ALL
      SELECT h.library_id, h.kind, h.target_id, h.version, b.attachment_id, 1
        FROM history h JOIN attachment_bindings b ON b.library_id=h.library_id
          AND b.kind=h.kind AND b.target_id=h.target_id AND b.version=h.prior
    )
    SELECT 1 FROM balance GROUP BY library_id, kind, target_id, version, attachment_id
    HAVING sum(delta)<>0 LIMIT 1
  `).get();
  if (mismatch) throw new Error('Invalid attachment history.');
}

const exclusive = constants.O_CREAT | constants.O_EXCL | constants.O_RDWR;

function safe<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    // Filesystem errors may contain private storage paths.
    const unavailable = new Error('Attachment storage unavailable.');
    if (error instanceof Error && 'code' in error && (error.code === 'ENOSPC' || error.code === 'EDQUOT')) {
      throw Object.assign(unavailable, { code: error.code });
    }
    throw unavailable;
  }
}

function folder(directory: string | undefined, create = false) {
  if (!directory || !fs.lstatSync(directory).isDirectory()) throw new Error('Missing storage directory');
  const root = join(directory, 'attachments');
  if (create && !fs.lstatSync(root, { throwIfNoEntry: false })) fs.mkdirSync(root, { mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory()) throw new Error('Invalid attachment directory');
  return root;
}

function staged(directory: string | undefined, key: string, create = false) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key)) throw new Error('Invalid upload key');
  return join(folder(directory, create), '.upload-' + key);
}

function object(directory: string | undefined, file: BlobInfo, create = false) {
  if (!/^[0-9a-f]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 0) {
    throw new Error('Invalid file metadata');
  }
  return join(folder(directory, create), file.sha256);
}

function withFile<T>(path: string, flags: number, work: (fd: number) => T): T {
  if (!(flags & constants.O_EXCL) && !fs.lstatSync(path).isFile()) throw new Error('Not a regular file');
  const fd = fs.openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    return work(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function syncFolder(path: string) {
  const fd = fs.openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function stamp(fd: number, size: number, links = 1n) {
  const stat = fs.fstatSync(fd, { bigint: true });
  if (!stat.isFile() || stat.nlink !== links || stat.size !== BigInt(size)) throw new Error('Invalid attachment');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

function writeAll(fd: number, bytes: Uint8Array, offset: number) {
  let written = 0;
  while (written < bytes.length) {
    const count = fs.writeSync(fd, bytes, written, bytes.length - written, offset + written);
    if (!count) throw new Error('Incomplete write');
    written += count;
  }
}

function verify(fd: number, file: BlobInfo, output?: number, links = 1n) {
  const initial = stamp(fd, file.size, links);
  const buffer = Buffer.allocUnsafe(65536);
  const hash = createHash('sha256');
  for (let offset = 0; offset < file.size;) {
    const length = fs.readSync(fd, buffer, 0, Math.min(file.size - offset, buffer.length), offset);
    if (!length) throw new Error('Incomplete attachment');
    const chunk = buffer.subarray(0, length);
    hash.update(chunk);
    if (output !== undefined) writeAll(output, chunk, offset);
    offset += length;
  }
  if (hash.digest('hex') !== file.sha256 || initial !== stamp(fd, file.size, links)) throw new Error('Corrupt attachment');
  return initial;
}

// A crash between link and unlink leaves exactly two names on a new, unbound
// object. Only a verified retry may remove the matching private upload name.
function recoverPublication(root: string, file: BlobInfo, bound: (digest: string) => boolean) {
  const target = join(root, file.sha256);
  const initial = fs.lstatSync(target, { bigint: true });
  if (initial.nlink !== 2n) return;
  if (!initial.isFile() || (initial.mode & 0o7777n) !== 0o600n || bound(file.sha256)
      || (process.geteuid && Number(initial.uid) !== process.geteuid())) throw new Error('Unexpected attachment link');
  function same(path: string) {
    const stat = fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return stat?.isFile() && stat.dev === initial.dev && stat.ino === initial.ino
      && stat.ctimeNs === initial.ctimeNs && stat.nlink === 2n;
  }
  const upload = /^\.upload-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const name = fs.readdirSync(root).find(name => upload.test(name) && same(join(root, name)));
  if (!name) throw new Error('Unknown attachment link');
  const path = join(root, name);
  withFile(target, constants.O_RDONLY, fd => {
    verify(fd, file, undefined, 2n);
    if (!same(target) || !same(path)) throw new Error('Attachment changed');
    fs.unlinkSync(path);
  });
}

// Use the snapshot's rows, never a live directory walk. This includes historical
// objects but excludes interrupted uploads and unreferenced objects.
export function checkAttachments(db: Database, source: string, destination?: string) {
  return safe(() => {
    let files = 0;
    let bytes = 0;
    for (const row of db.prepare('SELECT DISTINCT sha256, size FROM attachments').iterate()) {
      const file = { sha256: String(row.sha256), size: Number(row.size) };
      withFile(object(source, file), constants.O_RDONLY, input => {
        if (destination === undefined) {
          verify(input, file);
          return;
        }
        withFile(object(destination, file, true), exclusive, output => {
          verify(input, file, output);
          fs.fsyncSync(output);
          verify(output, file);
        });
      });
      files++;
      bytes += file.size;
      if (!Number.isSafeInteger(bytes)) throw new Error('Invalid total attachment size.');
    }
    if (files && destination !== undefined) syncFolder(folder(destination));
    return { files, bytes };
  });
}

function physicalStore(directory: string | undefined, bound: (digest: string) => boolean) {
  // Repeated range reads reuse a verified digest only for the same unchanged inode.
  const verified = new Map<string, string>();
  function remember(file: BlobInfo, verifiedStamp: string) {
    if (verified.size >= 64) verified.clear();
    verified.set(file.sha256, verifiedStamp);
  }

  function read(file: BlobInfo, offset: number, length: number) {
    return safe(() => {
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0
          || offset > file.size - length) throw new Error('Invalid attachment range');
      return withFile(object(directory, file), constants.O_RDONLY, fd => {
        const initial = stamp(fd, file.size);
        if (verified.get(file.sha256) !== initial) {
          remember(file, verify(fd, file));
        }
        const bytes = new Uint8Array(length);
        let done = 0;
        while (done < length) {
          const count = fs.readSync(fd, bytes, done, length - done, offset + done);
          if (!count) throw new Error('Incomplete range');
          done += count;
        }
        if (stamp(fd, file.size) !== initial) throw new Error('Attachment changed');
        return bytes;
      });
    });
  }

  return {
    read,
    writeChunk(key: string, offset: number, bytes: Uint8Array) {
      safe(() => {
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid upload offset');
        const path = staged(directory, key, offset === 0);
        withFile(path, offset === 0 ? exclusive : constants.O_WRONLY, fd => {
          stamp(fd, offset);
          try {
            writeAll(fd, bytes, offset);
          } catch (error) {
            if (offset === 0) fs.unlinkSync(path);
            else fs.ftruncateSync(fd, offset);
            throw error;
          }
        });
      });
    },
    finish(key: string, size: number, sha256: string) {
      safe(() => {
        const file = { size, sha256 };
        const path = staged(directory, key);
        const target = object(directory, file);
        withFile(path, constants.O_RDWR, fd => {
          verify(fd, file);
          fs.fsyncSync(fd);
          try {
            // Publish atomically on the same filesystem. Never overwrite an existing object.
            fs.linkSync(path, target);
          } catch (error) {
            if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
            recoverPublication(folder(directory), file, bound);
          }
          fs.unlinkSync(path);
          syncFolder(folder(directory));
          // Publication changes inode metadata. Cache only the verified final file.
          withFile(target, constants.O_RDONLY, published => remember(file, verify(published, file)));
        });
      });
    },
    discard(key: string) {
      safe(() => {
        const path = staged(directory, key, true);
        const entry = fs.lstatSync(path, { throwIfNoEntry: false });
        if (!entry) return;
        if (!entry.isFile()) throw new Error('Invalid upload');
        fs.unlinkSync(path);
      });
    },
  };
}

function attachment(row: Record<string, SQLOutputValue>): Attachment {
  return { id: String(row.id), name: String(row.name), size: Number(row.size), sha256: String(row.sha256) };
}

export function attachmentStore(db: Database, directory?: string) {
  const bound = db.prepare('SELECT 1 FROM attachments WHERE sha256=? LIMIT 1');
  const files = physicalStore(directory, digest => !!bound.get(digest));
  const visible = `(a.kind='source' OR EXISTS (
    SELECT 1 FROM live_documents d WHERE d.library_id=a.library_id AND d.id=a.target_id
  ))`;
  const select = db.prepare(`SELECT * FROM attachments a WHERE a.library_id=? AND a.id=? AND ${visible}`);
  const list = db.prepare(`SELECT a.* FROM attachment_bindings b JOIN attachments a
    ON a.library_id=b.library_id AND a.id=b.attachment_id AND a.kind=b.kind
      AND a.target_id=b.target_id AND a.version<=b.version
    WHERE b.library_id=? AND b.kind=? AND b.target_id=? AND b.version=? AND ${visible} ORDER BY b.seq`);
  const restore = db.prepare(`SELECT source_version FROM revision_restores
    WHERE library_id=? AND document_id=? AND version=?`);
  const remove = db.prepare(`INSERT INTO attachment_removals(library_id,kind,target_id,version,attachment_id)
    VALUES (?,?,?,?,?)`);
  const inherit = db.prepare(`INSERT INTO attachment_bindings(library_id,kind,target_id,version,attachment_id)
    SELECT b.library_id,b.kind,b.target_id,?,b.attachment_id FROM attachment_bindings b
    WHERE b.library_id=? AND b.kind=? AND b.target_id=? AND b.version=?
      AND NOT EXISTS (SELECT 1 FROM attachment_removals r WHERE r.library_id=b.library_id
        AND r.kind=b.kind AND r.target_id=b.target_id AND r.version=? AND r.attachment_id=b.attachment_id)
    ORDER BY b.seq`);
  const add = db.prepare(`INSERT INTO attachments(library_id,id,kind,target_id,version,name,size,sha256)
    VALUES (?,?,?,?,?,?,?,?)`);
  return {
    ...files,
    bind(library: string, kind: Kind, id: string, version: number, copyFrom: number | null,
        additions: Attachment[], removedIds: string[] = []) {
      const restoredFrom = kind === 'document' && version > 1
        ? restore.get(library, id, version)?.source_version : undefined;
      const expected = restoredFrom ?? (version === 1 ? null : version - 1);
      if (!Number.isSafeInteger(version) || version < 1 || copyFrom !== expected
          || (restoredFrom !== undefined && (additions.length || removedIds.length))
          || (copyFrom === null && removedIds.length)) throw new Error('Invalid attachment source');
      if (copyFrom !== null) {
        for (const fileId of removedIds) remove.run(library, kind, id, version, fileId);
        inherit.run(version, library, kind, id, copyFrom, version);
      }
      for (const file of additions) {
        files.read(file, 0, 0);
        add.run(library, file.id, kind, id, version, file.name, file.size, file.sha256);
      }
    },
    list(library: string, kind: Kind, id: string, version: number) {
      return list.all(library, kind, id, version).map(attachment);
    },
    get(library: string, attachmentId: string) {
      const row = select.get(library, attachmentId);
      if (!row) return undefined;
      const kind = row.kind;
      if (kind !== 'document' && kind !== 'source') throw new Error('Invalid attachment kind');
      return { kind: kind as Kind, targetId: String(row.target_id), version: Number(row.version), file: attachment(row) };
    },
  };
}
