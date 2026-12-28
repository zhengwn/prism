import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { AutomaticBackup } from '@prism/contracts';

const backupName = /^prism-\d+-[a-zA-Z0-9]{6}$/;
const digest = /^[0-9a-f]{64}$/;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const invalid = (): never => { throw new Error('Automatic backup catalog mismatch.'); };

// A protected path may not have been created yet. Resolve aliases in the part
// that does exist before creating anything, including parents of the backup root.
function canonical(path: string): string {
  const parents: string[] = [];
  let cursor = resolve(path);
  while (!fs.lstatSync(cursor, { throwIfNoEntry: false })) {
    const parent = dirname(cursor);
    if (parent === cursor) invalid();
    parents.push(basename(cursor));
    cursor = parent;
  }
  return join(fs.realpathSync.native(cursor), ...parents.reverse());
}

export function backupDirectory(value: string, excluded: string[]) {
  const requested = resolve(value);
  if (!isAbsolute(value) || requested === dirname(requested)) invalid();
  const root = canonical(requested);
  // Match the maintenance commands' handling of macOS system temporary paths.
  const systemAlias = process.platform === 'darwin' && /^\/(tmp|var)(\/|$)/.test(requested) && root === '/private' + requested;
  if (root !== requested && !systemAlias) invalid();
  const key = (path: string) => (path.endsWith(sep) ? path : path + sep).normalize('NFC').toLowerCase();
  for (const path of excluded) {
    for (const other of [resolve(path), canonical(path)]) {
      if (key(root).startsWith(key(other)) || key(other).startsWith(key(root))) invalid();
    }
  }
  // A manual snapshot can be outside every protected service path. Do not
  // create an automatic repository inside that snapshot or its attachments.
  for (let parent = root; parent !== dirname(parent); parent = dirname(parent)) {
    if (fs.lstatSync(join(parent, 'snapshot.sqlite'), { throwIfNoEntry: false })
        && fs.lstatSync(join(parent, 'sha256'), { throwIfNoEntry: false })) invalid();
  }
  fs.mkdirSync(root, { mode: 0o700, recursive: true });
  if (fs.realpathSync.native(root) !== root || !fs.lstatSync(root).isDirectory()) invalid();
  return root;
}

function syncDirectory(path: string) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function directory(path: string) {
  const stat = fs.lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) invalid();
  return [stat.dev, stat.ino].join(':');
}

function file(path: string) {
  const stat = fs.lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n) invalid();
  return stat;
}

function stamp(stat: fs.BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}

function readRecord(path: string) {
  const stat = file(path);
  if (stat.size > 4096n) invalid();
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (stamp(fs.fstatSync(fd, { bigint: true })) !== stamp(stat)) invalid();
    const record: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (stamp(file(path)) !== stamp(stat)) invalid();
    return { record, identity: stamp(stat) };
  } finally {
    fs.closeSync(fd);
  }
}

function validate(item: AutomaticBackup) {
  if (!item || typeof item.name !== 'string' || !backupName.test(item.name)
      || ![item.createdAt, item.verifiedAt, item.files, item.bytes, item.schema].every(n => Number.isSafeInteger(n) && n >= 0)
      || !Number.isFinite(new Date(item.verifiedAt).getTime())
      || !item.schema || item.verifiedAt < item.createdAt) invalid();
  const { name, createdAt, verifiedAt, schema, files, bytes } = item;
  return { name, createdAt, verifiedAt, schema, files, bytes };
}

// The cheap view detects replaced directories, missing files and changed
// top-level entries without walking all historical attachments on every poll.
function header(folder: string) {
  const id = directory(folder);
  const entries = fs.readdirSync(folder).sort().join(',');
  if (entries !== 'attachments,sha256,snapshot.sqlite' && entries !== 'sha256,snapshot.sqlite') invalid();
  const objects = entries.startsWith('attachments,') ? fs.lstatSync(join(folder, 'attachments'), { bigint: true }) : undefined;
  if (objects && !objects.isDirectory()) invalid();
  const db = file(join(folder, 'snapshot.sqlite'));
  const sum = file(join(folder, 'sha256'));
  if (!db.size || sum.size !== 65n) invalid();
  return { id, db: stamp(db), sum: stamp(sum), objects: objects ? stamp(objects) : null };
}

// Registration and pruning also bind each file by name and identity. Neither
// the folder name nor a checksum supplied by the backup authorizes deletion.
function manifest(folder: string, item?: AutomaticBackup) {
  const files = new Map<string, string>();
  const top = header(folder);
  const objects = join(folder, 'attachments');
  let bytes = 0;
  if (top.objects) {
    for (const name of fs.readdirSync(objects).sort()) {
      if (!digest.test(name)) invalid();
      const stat = file(join(objects, name));
      files.set(join('attachments', name), stamp(stat));
      bytes += Number(stat.size);
    }
  }
  if (item && (item.files !== files.size || item.bytes !== bytes || Boolean(item.files) !== Boolean(top.objects))) invalid();
  files.set('sha256', top.sum);
  files.set('snapshot.sqlite', top.db);
  return { top, files, version: hash([top, [...files]]) };
}

type Entry = { item: AutomaticBackup; version: string; identity: string };

export function backupCatalog(data: string, root: string) {
  const base = join(data, 'automatic-backups');
  const records = join(base, hash(root));
  function scope() {
    const db = file(join(data, 'prism.db'));
    if (fs.realpathSync.native(root) !== root) invalid();
    return [directory(data), [db.dev, db.ino].join(':'), directory(root)];
  }
  const instance = hash(scope());
  function check(create: boolean) {
    if (instance !== hash(scope())) invalid();
    for (const path of [base, records]) {
      if (!fs.lstatSync(path, { throwIfNoEntry: false })) {
        if (!create) return false;
        fs.mkdirSync(path, { mode: 0o700 });
      }
      directory(path);
    }
    return true;
  }
  function read(name: string): Entry {
    if (!backupName.test(name)) invalid();
    const { record, identity } = readRecord(join(records, name + '.json'));
    if (!record || typeof record !== 'object') invalid();
    const { item: value, version, seal } = record as { item: AutomaticBackup; version: string; seal: string };
    const item = validate(value);
    if (name !== item.name || typeof version !== 'string' || !digest.test(version)
        || seal !== hash([instance, item, version, header(join(root, name))])) {
      invalid();
    }
    return { item, version, identity };
  }
  function all(expected?: Iterable<string>) {
    const entries: Entry[] = [];
    let damaged = 0;
    const filenames = new Set(check(false) ? fs.readdirSync(records) : []);
    // Missing records have no directory entry to enumerate. Count a damaged
    // but still present record only in the normal validation pass below.
    if (expected) for (const name of new Set(expected)) {
      if (!filenames.has(name + '.json')) damaged++;
    }
    for (const filename of filenames) {
      try {
        if (!filename.endsWith('.json')) invalid();
        entries.push(read(filename.slice(0, -5)));
      } catch { damaged++; }
    }
    entries.sort((a, b) => b.item.createdAt - a.item.createdAt || b.item.verifiedAt - a.item.verifiedAt ||
      a.item.name.localeCompare(b.item.name));
    return { entries, damaged };
  }
  function capture(folder: string) {
    check(false);
    const parent = dirname(folder);
    if (parent !== root) {
      if (dirname(parent) !== root || !/^prism-check-[a-zA-Z0-9]{6}$/.test(basename(parent))) invalid();
      directory(parent);
    }
    if (!backupName.test(basename(folder))) invalid();
    return manifest(folder).version;
  }
  function register(verified: AutomaticBackup, captured: string) {
    const item = validate(verified);
    check(true);
    const folder = join(root, item.name);
    const { top, version } = manifest(folder, item);
    if (version !== captured) invalid();
    // Seal the same header whose identity was checked against the capture.
    const seal = hash([instance, item, version, top]);
    const path = join(records, item.name + '.json');
    const temporary = join(records, '.' + randomUUID());
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify({ item, version, seal }));
      fs.fsyncSync(fd);
      check(false);
      if (stamp(file(temporary)) !== stamp(fs.fstatSync(fd, { bigint: true }))
          || seal !== hash([instance, item, version, header(folder)])) invalid();
      // Atomic publication must never replace another process's ownership record.
      fs.linkSync(temporary, path);
    } finally {
      try {
        const current = fs.lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
        if (current && stamp(current) === stamp(fs.fstatSync(fd, { bigint: true }))) fs.unlinkSync(temporary);
      } finally { fs.closeSync(fd); }
    }
    syncDirectory(records);
    read(item.name);
  }
  function match(entry: Entry) {
    check(false);
    const { item, identity, version } = entry;
    const current = read(item.name);
    if (current.identity !== identity || current.version !== version) invalid();
  }
  function matchContents(entry: Entry) {
    match(entry);
    if (manifest(join(root, entry.item.name), entry.item).version !== entry.version) invalid();
  }
  function matchSet(expected: Set<string>) {
    if (!check(false)) invalid();
    const names = fs.readdirSync(records);
    if (names.length !== expected.size || names.some(name => !expected.has(name))) invalid();
  }
  function remove(entry: Entry, retained: Entry[], expectedRecords: Set<string>) {
    const { item, identity, version } = entry;
    matchContents(entry);
    const folder = join(root, item.name);
    // Quarantine first. After an interruption the catalog remains invalid and
    // nothing at the original pathname will be mistaken for our backup.
    const scratch = fs.mkdtempSync(join(root, '.prism-pruning-'));
    const staged = join(scratch, item.name);
    fs.renameSync(folder, staged);
    syncDirectory(scratch);
    syncDirectory(root);
    const frozen = manifest(staged, item);
    if (frozen.version !== version) invalid();
    // Keep the staged copy intact if the requested number of retained copies
    // or our authorization to remove this exact backup changed during the move.
    for (const survivor of retained) matchContents(survivor);
    const path = join(records, item.name + '.json');
    matchSet(expectedRecords);
    if (stamp(file(path)) !== identity) invalid();
    for (const [name, expected] of frozen.files) {
      const target = join(staged, name);
      if (stamp(file(target)) !== expected) invalid();
      fs.unlinkSync(target);
    }
    if (item.files) fs.rmdirSync(join(staged, 'attachments'));
    fs.rmdirSync(staged);
    fs.rmdirSync(scratch);
    syncDirectory(root);
    check(false);
    if (stamp(file(path)) !== identity) invalid();
    fs.unlinkSync(path);
    syncDirectory(records);
  }
  return {
    capture,
    assertCurrent() { check(false); },
    register,
    list(expected?: Iterable<string>) {
      const { entries, damaged } = all(expected);
      return { items: entries.map(entry => entry.item), invalid: damaged };
    },
    prune(keep: number, verify: (folder: string) => void, removed?: (name: string) => void,
        expected?: Iterable<string>) {
      if (!Number.isSafeInteger(keep) || keep < 1) invalid();
      const approved = expected && new Set(expected);
      const { entries, damaged } = all(approved);
      if (damaged || (approved && entries.length !== approved.size)) invalid();
      const retained = entries.slice(0, keep);
      const expired = entries.slice(keep).reverse();
      if (!expired.length) return 0;
      const expectedRecords = new Set(entries.map(entry => entry.item.name + '.json'));
      // Nothing is removed until every candidate and the newest retained backup
      // pass a real restore. Check for external changes during those restores.
      const latest = entries[0]!;
      for (const entry of [...expired, latest]) {
        match(entry);
        verify(join(root, entry.item.name));
      }
      for (const entry of entries) matchContents(entry);
      for (const entry of expired) {
        matchSet(expectedRecords);
        match(latest);
        remove(entry, retained, expectedRecords);
        expectedRecords.delete(entry.item.name + '.json');
        removed?.(entry.item.name);
      }
      return expired.length;
    },
  };
}
