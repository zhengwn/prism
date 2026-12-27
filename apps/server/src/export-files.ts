import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { markdownExport, type DocumentStore, type ExportFile } from '@prism/core';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export class ExportConflict extends Error {
  constructor() { super('Export stopped. Check for external changes.'); }
}

export function exportDirectory(value: string, protectedPaths: string[]) {
  if (!isAbsolute(value) || resolve(value) === dirname(resolve(value))) throw new Error('Use an absolute export directory.');
  const root = resolve(value);
  function inside(a: string, b: string) {
    const name = relative(a, b);
    return name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name);
  }
  for (const path of protectedPaths) {
    const original = resolve(path);
    const canonical = fs.existsSync(original) ? fs.realpathSync.native(original) : original;
    for (const dir of [original, canonical]) {
      if (inside(dir, root) || inside(root, dir)) throw new Error('Use a separate export directory outside data and web roots.');
    }
  }
  return root;
}

export const exportKey = (directory: string) => hash(resolve(directory));

function directory(path: string, create: boolean, created?: string[]) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat && create) {
    fs.mkdirSync(path, { mode: 0o700 });
    created?.push(path);
  } else if (stat && !stat.isDirectory()) throw new ExportConflict();
  else if (!stat) return false;
  if (fs.realpathSync.native(path) !== path) throw new ExportConflict();
  return true;
}

function destination(root: string, name: string, create = false, created?: string[]) {
  const parts = name.split('/');
  if ((name !== 'index.md' && !/^(documents|sources|history|attachments)\//.test(name))
      || parts.some(part => !part || part === '.' || part === '..' || /[\\\p{Cc}]/u.test(part))) throw new ExportConflict();
  if (!directory(root, false)) throw new ExportConflict();
  let current = root;
  for (const part of parts.slice(0, -1)) {
    current = join(current, part);
    if (!directory(current, create, created)) break;
  }
  return join(root, ...parts);
}

type Identity = Pick<fs.Stats, 'dev' | 'ino'>;
type Stamp = Identity & { sha256: string };
type Staged = { path: string; stat: fs.Stats };

function sameFile(a: Identity, b: Identity) {
  return a.dev === b.dev && a.ino === b.ino;
}

function stamp(path: string): Stamp | undefined {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw new ExportConflict();
  const file = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const start = fs.fstatSync(file);
    if (!sameFile(start, stat) || !start.isFile() || start.nlink !== 1) throw new ExportConflict();
    const digest = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(512 * 1024, start.size + 1));
    let count: number;
    while ((count = fs.readSync(file, buffer)) > 0) digest.update(buffer.subarray(0, count));
    const end = fs.fstatSync(file);
    const current = fs.lstatSync(path, { throwIfNoEntry: false });
    if (end.ctimeMs !== start.ctimeMs || end.size !== start.size || !current || !sameFile(current, end)) {
      throw new ExportConflict();
    }
    return { dev: start.dev, ino: start.ino, sha256: digest.digest('hex') };
  } finally {
    fs.closeSync(file);
  }
}

function matches(path: string, expected: Stamp) {
  const actual = stamp(path);
  return actual && sameFile(actual, expected) && actual.sha256 === expected.sha256;
}

type Change = {
  path: string; before?: Stamp; after?: string; prepared?: Staged; saved?: string; installed?: Stamp;
};

function stage(store: DocumentStore, path: string, value: ExportFile['content'], change: Change) {
  const fd = fs.openSync(path, 'wx', 0o600);
  try {
    if (typeof value === 'string') fs.writeFileSync(fd, value);
    else {
      for (let offset = 0; offset < value.size; offset += 524288) {
        const bytes = store.delivery.read(value, offset, Math.min(524288, value.size - offset));
        fs.writeFileSync(fd, bytes);
      }
      if (!value.size) store.delivery.read(value, 0, 0);
    }
    fs.fsyncSync(fd);
  } finally {
    // Only claim a name after our exclusive open succeeds. On a partial write
    // retain enough information to distinguish our own staging file from a replacement.
    try {
      change.prepared = { path, stat: fs.fstatSync(fd) };
    } finally {
      fs.closeSync(fd);
    }
  }
}

function stagedFile({ path, stat: expected }: Staged, links: number) {
  const actual = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!actual || !actual.isFile() || actual.nlink !== links || !sameFile(expected, actual)
      || actual.size !== expected.size || actual.mtimeMs !== expected.mtimeMs) throw new ExportConflict();
  return actual;
}

function install(root: string, scratch: string, changes: Change[], created: string[]) {
  for (const [i, change] of changes.entries()) {
    const path = destination(root, change.path, Boolean(change.prepared), created);
    if (change.before) {
      const saved = join(scratch, 'old-' + i);
      const original = fs.lstatSync(path, { throwIfNoEntry: false });
      if (!original?.isFile() || original.nlink !== 1 || !sameFile(original, change.before)
          || fs.lstatSync(saved, { throwIfNoEntry: false })) {
        throw new ExportConflict();
      }
      fs.renameSync(path, saved);
      change.saved = saved;
      if (!matches(saved, change.before)) throw new ExportConflict();
    }
    if (change.prepared) {
      // An external creator wins a race for this path. Never replace a name we do not own.
      const { dev, ino } = stagedFile(change.prepared, 1);
      fs.linkSync(change.prepared.path, path);
      change.installed = { dev, ino, sha256: change.after! };
      stagedFile(change.prepared, 2);
      fs.unlinkSync(change.prepared.path);
      delete change.prepared;
    }
  }
}

function undo(root: string, changes: Change[], created: string[]) {
  let conflict = false;
  for (const change of changes.toReversed()) {
    if (!change.installed && !change.saved) continue;
    try {
      const path = destination(root, change.path, true);
      if (change.saved) {
        const saved = fs.lstatSync(change.saved, { throwIfNoEntry: false });
        if (!saved || !sameFile(saved, change.before!) || saved.nlink !== 1) { conflict = true; continue; }
      }
      if (change.installed) {
        if (!matches(path, change.installed)) { conflict = true; continue; }
        fs.unlinkSync(path);
      }
      if (change.saved) {
        fs.linkSync(change.saved, path);
        fs.unlinkSync(change.saved);
        delete change.saved;
      }
    } catch {
      // Continue undoing unrelated paths. Keep the displaced version if its name was reclaimed.
      conflict = true;
    }
  }
  for (const path of created.toReversed()) {
    try { fs.rmdirSync(path); } catch { conflict = true; }
  }
  if (conflict) throw new ExportConflict();
}

function cleanup(scratch: string, changes: Change[], committed: boolean) {
  let conflict = false;
  for (const change of changes) {
    try {
      if (change.prepared) {
        stagedFile(change.prepared, 1);
        fs.unlinkSync(change.prepared.path);
      }
      if (committed && change.saved) {
        // An editor can still write through a descriptor opened before the rename.
        // Keep its displaced file in the private directory if it changed during commit.
        if (!matches(change.saved, change.before!)) throw new ExportConflict();
        fs.unlinkSync(change.saved);
      }
    } catch {
      conflict = true;
    }
  }
  if (fs.readdirSync(scratch).length) throw new ExportConflict();
  fs.rmdirSync(scratch);
  if (conflict) throw new ExportConflict();
}

// This runs off the HTTP event loop. Build from one generation and hold the final writer lock only for publication.
export function publishMarkdown(store: DocumentStore, owner: string, root: string, rebuild = false, origin?: string) {
  const { delivery } = store;
  const key = exportKey(root);
  const generation = delivery.generation();
  const previous = delivery.ledger(key);
  const files = markdownExport(store, owner, origin);
  if (generation !== delivery.generation()) throw new Error('Stale export.');
  if (fs.realpathSync.native(dirname(root)) !== dirname(root)) throw new ExportConflict();
  directory(root, true);
  const existing = fs.readdirSync(root);
  // A process killed during the installation may have left a private copy of a displaced file.
  if ((!previous && existing.length) || existing.some(name => name.startsWith('.prism-'))) throw new ExportConflict();

  const desired = new Map(files.map(file => [file.path, file.content]));
  const digests = files.map(({ path, content }) => ({ path, sha256: typeof content === 'string' ? hash(content) : content.sha256 }));
  const old = new Map(previous?.files.map(entry => [entry.path, entry.sha256]));
  const changes: Change[] = [];
  for (const { path, sha256 } of digests) {
    const prior = old.get(path);
    const actual = stamp(destination(root, path));
    if (actual !== undefined && actual.sha256 !== prior) throw new ExportConflict();
    if (actual && !rebuild && actual.sha256 === sha256) continue;
    changes.push({ path, after: sha256, ...(actual && { before: actual }) });
  }
  for (const [path, before] of old) {
    if (desired.has(path)) continue;
    const actual = stamp(destination(root, path));
    if (actual && actual.sha256 !== before) throw new ExportConflict();
    if (actual) changes.push({ path, before: actual });
  }

  const scratch = fs.mkdtempSync(join(root, '.prism-'));
  const created: string[] = [];
  let committed = false;
  try {
    for (const [i, change] of changes.entries()) {
      if (!change.after) continue;
      const path = join(scratch, 'new-' + i);
      stage(store, path, desired.get(change.path)!, change);
      if (stamp(path)?.sha256 !== change.after) throw new Error('Staged file failed verification.');
    }
    delivery.commit(key, generation, digests, () => install(root, scratch, changes, created));
    committed = true;
  } catch (error) {
    undo(root, changes, created);
    throw error;
  } finally {
    cleanup(scratch, changes, committed);
  }
  // Clean only empty directories that were previously needed by a managed path.
  for (const change of changes) {
    if (change.after) continue;
    let dir = dirname(destination(root, change.path));
    while (dir !== root) {
      try { fs.rmdirSync(dir); } catch { break; }
      dir = dirname(dir);
    }
  }
  return { generation, files: files.length, changed: changes.length };
}
