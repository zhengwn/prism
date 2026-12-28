import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { backupCatalog, backupDirectory } from '../../apps/server/src/backup-catalog.js';
import type { AutomaticBackup } from '../../packages/contracts/src/index.js';
import { Documents } from '../../packages/core/src/index.js';
import { backupStorage, createCheckedBackup, openStorage, rehearseBackup } from '../../packages/database/src/index.js';

function temp() {
  const dir = fs.mkdtempDisposableSync(join(fs.realpathSync(tmpdir()), 'prism-catalog-'));
  onTestFinished(() => dir.remove());
  return dir.path;
}

function fixture() {
  const base = temp();
  const data = join(base, 'data');
  const storage = openStorage(data);
  const docs = new Documents(storage.documents);
  onTestFinished(() => { docs.attachments.close(); storage.close(); });
  storage.auth.createOwner('owner', 'Tester', 'disabled');
  const root = backupDirectory(join(base, 'copies'), [data]);
  const catalog = backupCatalog(data, root);
  const location = (item: AutomaticBackup) => join(root, item.name);
  let createdAt = Date.now();
  const verify = (folder: string) => rehearseBackup(folder, root);
  function save() {
    const folder = createCheckedBackup(data, root);
    const capture = catalog.capture(folder);
    const item = { name: basename(folder), createdAt: createdAt++, verifiedAt: createdAt, ...verify(folder) };
    catalog.register(item, capture);
    return item;
  }
  function attach() {
    const bytes = Buffer.from('history');
    const file = docs.attachments.upload('owner', {
      id: randomUUID(), name: 'evidence.txt', offset: 0, size: bytes.length,
    }, bytes);
    const page = docs.write('owner', null, { requestId: randomUUID(), baseVersion: 0, title: 'Draft', uploadIds: [file.id] });
    docs.write('owner', page.id, { requestId: randomUUID(), baseVersion: 1, removeAttachmentIds: [page.attachments![0]!.id] });
    return page.attachments![0]!.sha256;
  }
  return { base, data, root, catalog, save, verify, location, attach };
}

test('the backup directory must be separate from protected paths even through absent or aliased parents', () => {
  const base = temp();
  const data = join(base, 'server');
  const web = join(base, 'web');
  const alias = join(base, 'alias');
  fs.mkdirSync(data);
  fs.symlinkSync(data, alias, 'dir');
  for (const value of ['.', '/', 'relative', data, alias, base, join(alias, 'hidden'), join(data, 'child'), join(web, 'future')]) {
    expect(() => backupDirectory(value, [data, web])).toThrow();
  }
  expect(fs.existsSync(web)).toBe(false);
  expect(fs.readdirSync(data)).toEqual([]);
  expect(() => backupDirectory(join(data, 'copy'), [join(alias, 'copy', 'not-created')])).toThrow();
  const root = join(base, 'nested', 'backup');
  expect(backupDirectory(root, [data, web])).toBe(root);
  expect(fs.statSync(root).mode & 0o777).toBe(0o700);
  fs.symlinkSync(root, join(base, 'shortcut'));
  expect(() => backupDirectory(join(base, 'shortcut'), [data])).toThrow();
});

test('automatic maintenance does not create its working directory in a manual snapshot', () => {
  const { root, data, attach, verify } = fixture();
  attach();
  const manual = backupStorage(data, root);
  const nested = join(manual, 'attachments', 'scheduled');
  expect(() => backupDirectory(nested, [data])).toThrow();
  expect(fs.existsSync(nested)).toBe(false);
  expect(() => backupDirectory(manual, [data])).toThrow();
  verify(manual);
});

test('only registered, rehearsed automatic backups participate in retention across restarts', () => {
  const { data, root, catalog, save, verify, location, attach } = fixture();
  const manual = backupStorage(data, root);
  const upgrade = backupStorage(data);
  const partial = fs.mkdtempSync(join(root, 'prism-10-'));
  fs.writeFileSync(join(partial, 'snapshot.sqlite'), 'incomplete');
  const first = save();
  attach();
  const second = save();
  const latest = save();
  const capture = catalog.capture(location(second));
  expect(() => catalog.register({ ...second, name: '../' + second.name }, capture)).toThrow();
  expect(() => catalog.register(second, capture)).toThrow();
  expect(() => catalog.register({ ...latest, name: basename(partial) }, capture)).toThrow();
  expect(catalog.list()).toEqual({ items: [latest, second, first], invalid: 0 });
  const restarted = backupCatalog(data, root);
  const checks = vi.fn(verify);
  expect(restarted.prune(3, checks)).toBe(0);
  expect(checks).not.toHaveBeenCalled();
  expect(restarted.prune(1, checks)).toBe(2);
  expect(checks.mock.calls.map(([folder]) => folder).sort()).toEqual([first, second, latest].map(location).sort());
  expect(catalog.list()).toEqual({ items: [latest], invalid: 0 });
  for (const folder of [manual, upgrade, location(latest)]) verify(folder);
  expect(fs.existsSync(location(first))).toBe(false);
  expect(fs.existsSync(location(second))).toBe(false);
  expect(fs.readFileSync(join(partial, 'snapshot.sqlite'), 'utf8')).toBe('incomplete');
});

test('a backup captured in the private staging directory stays identifiable across publication', () => {
  const { catalog, root, data, verify, attach } = fixture();
  attach();
  using staging = fs.mkdtempDisposableSync(join(root, 'prism-check-'));
  const folder = backupStorage(data, staging.path);
  const name = basename(folder);
  const alias = join(root, 'prism-check-alias1');
  fs.symlinkSync(staging.path, alias, 'dir');
  expect(() => catalog.capture(join(alias, name))).toThrow();
  const capture = catalog.capture(folder);
  const item = { name, createdAt: 1, verifiedAt: 2, ...verify(folder) };
  catalog.assertCurrent();
  fs.renameSync(folder, join(root, name));
  catalog.register(item, capture);
  expect(catalog.list()).toEqual({ items: [item], invalid: 0 });
});

test('missing records and damaged entries are each reported once against the persisted inventory', () => {
  const { data, base, catalog, save } = fixture();
  const first = save();
  const second = save();
  const latest = save();
  const expected = [first.name, second.name, first.name, latest.name];
  const parent = join(data, 'automatic-backups');
  const scope = join(parent, fs.readdirSync(parent)[0]!);
  fs.renameSync(join(scope, first.name + '.json'), join(base, 'first'));
  fs.writeFileSync(join(scope, second.name + '.json'), 'incomplete');
  expect(catalog.list(expected)).toEqual({ items: [latest], invalid: 2 });
  fs.renameSync(parent, join(base, 'detached'));
  expect(catalog.list(expected)).toEqual({ items: [], invalid: 3 });
  expect(fs.existsSync(parent)).toBe(false);
});

test('pruning acknowledges only durable removals before an interruption', () => {
  const { data, catalog, save, location, verify } = fixture();
  const [oldest, next, latest] = [save(), save(), save()] as const;
  const expected = new Set([oldest.name, next.name, latest.name]);
  const unlink = fs.unlinkSync;
  const failure = vi.spyOn(fs, 'unlinkSync').mockImplementation(path => {
    if (String(path).endsWith(next.name + '.json')) throw new Error('interrupted');
    unlink(path);
  });
  try {
    expect(() => catalog.prune(1, verify, name => {
      expect(fs.existsSync(location(oldest))).toBe(false);
      const parent = join(data, 'automatic-backups');
      expect(fs.existsSync(join(parent, fs.readdirSync(parent)[0]!, name + '.json'))).toBe(false);
      expected.delete(name);
    })).toThrow('interrupted');
  } finally { failure.mockRestore(); }
  expect([...expected]).toEqual([next.name, latest.name]);
  expect(catalog.list(expected)).toEqual({ items: [latest], invalid: 1 });
  verify(location(latest));
});

test('the entire approved registration set must still be present before pruning', () => {
  const { data, catalog, save, location, verify, base } = fixture();
  const records = join(data, 'automatic-backups');
  const copies = [save(), save(), save()];
  const expected = copies.map(item => item.name);
  const scope = join(records, fs.readdirSync(records)[0]!);
  const newest = join(scope, copies[2]!.name + '.json');
  fs.renameSync(newest, join(base, 'newest'));
  const checked = vi.fn(verify);
  expect(() => catalog.prune(1, checked, undefined, expected.values())).toThrow();
  fs.renameSync(join(base, 'newest'), newest);
  const extra = save();
  expect(() => catalog.prune(1, checked, undefined, expected.values())).toThrow();
  expect(checked).not.toHaveBeenCalled();
  const current = [...expected, extra.name];
  expect(() => catalog.prune(1, path => {
    verify(path);
    if (path === location(extra)) fs.writeFileSync(join(scope, 'incomplete'), 'partial');
  }, undefined, current.values())).toThrow();
  for (const copy of [...copies, extra]) verify(location(copy));
});

test('a valid but substituted copy cannot become a managed backup during rehearsal', () => {
  const { catalog, root, data, base, verify, save, attach } = fixture();
  attach();
  const folder = createCheckedBackup(data, root);
  const capture = catalog.capture(folder);
  fs.renameSync(folder, join(base, 'original'));
  fs.renameSync(backupStorage(data, root), folder);
  const item = { name: basename(folder), createdAt: 1, verifiedAt: 2, ...verify(folder) };
  expect(() => catalog.register(item, capture)).toThrow();
  save();
  expect(catalog.prune(1, verify)).toBe(0);
  verify(folder);
});

test('registration cannot combine the rehearsed manifest and the header of a replacement copy', () => {
  const { data, root, base, catalog, verify } = fixture();
  const folder = createCheckedBackup(data, root);
  const capture = catalog.capture(folder);
  const item = { name: basename(folder), createdAt: 1, verifiedAt: 2, ...verify(folder) };
  const manual = backupStorage(data, root);
  let swapped = false;
  const originalStat = fs.lstatSync;
  const stat = vi.spyOn(fs, 'lstatSync').mockImplementation(new Proxy(originalStat, {
    apply(target, self, args) {
      const result = Reflect.apply(target, self, args);
      if (!swapped && args[0] === join(folder, 'sha256')) {
        swapped = true;
        fs.renameSync(folder, join(base, 'original'));
        fs.renameSync(manual, folder);
      }
      return result;
    },
  }));
  try { expect(() => catalog.register(item, capture)).toThrow(); } finally { stat.mockRestore(); }
  expect(swapped).toBe(true);
  expect(catalog.list().items).toEqual([]);
  verify(folder);
  verify(join(base, 'original'));
});

test('pruning leaves all copies intact on failed verification or an unsafe retention limit', () => {
  const { save, catalog, location } = fixture();
  const items = [save(), save(), save()];
  for (const keep of [0, -1, 1.5, Infinity]) expect(() => catalog.prune(keep, () => {})).toThrow();
  for (const item of items) {
    expect(() => catalog.prune(1, folder => {
      if (folder === location(item)) throw new Error('damaged');
    })).toThrow('damaged');
    expect(catalog.list()).toEqual({ items: items.toReversed(), invalid: 0 });
  }
});

test.each(['hard link', 'symlink', 'missing', 'extra', 'replacement', 'bad catalog'])(
  'an automatic backup with a %s cannot authorize removal and does not prevent registering a new one', fault => {
    const { base, data, catalog, location, save } = fixture();
    const item = save();
    const folder = location(item);
    const snapshot = join(folder, 'snapshot.sqlite');
    const other = join(base, 'other');
    switch (fault) {
      case 'hard link': fs.linkSync(snapshot, other); break;
      case 'symlink': fs.renameSync(folder, other); fs.symlinkSync(other, folder, 'dir'); break;
      case 'missing': fs.renameSync(folder, other); break;
      case 'extra': fs.writeFileSync(join(folder, 'unrelated'), 'private'); break;
      case 'replacement': fs.renameSync(folder, other); fs.cpSync(other, folder, { recursive: true }); break;
      case 'bad catalog': {
        const dir = join(data, 'automatic-backups');
        const path = join(dir, fs.readdirSync(dir)[0]!, item.name + '.json');
        fs.writeFileSync(path, JSON.stringify({ item: { ...item, name: '../other' } }));
        break;
      }
    }
    const fresh = save();
    expect(catalog.list()).toEqual({ items: [fresh], invalid: 1 });
    expect(() => catalog.prune(1, () => {})).toThrow();
    expect(fs.existsSync(other) || fs.existsSync(snapshot)).toBe(true);
  },
);

test('a same-byte replacement during the final rehearsal invalidates the attachment manifest', () => {
  const { base, catalog, save, location, verify, attach } = fixture();
  const hash = attach();
  const old = save();
  const latest = save();
  const path = join(location(old), 'attachments', hash);
  expect(() => catalog.prune(1, folder => {
    verify(folder);
    if (folder === location(latest)) {
      fs.renameSync(path, join(base, 'original'));
      fs.writeFileSync(path, 'history');
    }
  })).toThrow();
  expect(fs.readFileSync(path, 'utf8')).toBe('history');
  verify(location(old));
  verify(location(latest));
});

test('a renamed root or a swapped catalog never inherits permission to prune a different volume', () => {
  const { base, root, data, save, catalog } = fixture();
  save();
  const other = join(base, 'other');
  fs.renameSync(root, other);
  fs.mkdirSync(root);
  expect(() => catalog.assertCurrent()).toThrow();
  expect(() => catalog.list()).toThrow();
  expect(backupCatalog(data, root).list()).toEqual({ items: [], invalid: 1 });
  fs.rmdirSync(root);
  fs.renameSync(other, root);
  const records = join(data, 'automatic-backups');
  fs.renameSync(records, other);
  fs.symlinkSync(other, records);
  expect(() => catalog.list()).toThrow();
});

test('quarantine never removes a new directory that claimed the old backup name', () => {
  const { save, catalog, location, verify } = fixture();
  const folder = location(save());
  const latest = save();
  const rename = fs.renameSync;
  const move = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    rename(from, to);
    if (from === folder) {
      fs.mkdirSync(folder);
      fs.writeFileSync(join(folder, 'snapshot.sqlite'), 'independent');
    }
  });
  try { expect(catalog.prune(1, verify)).toBe(1); } finally { move.mockRestore(); }
  expect(fs.readFileSync(join(folder, 'snapshot.sqlite'), 'utf8')).toBe('independent');
  expect(fs.readdirSync(dirname(folder)).sort()).toEqual([basename(folder), latest.name].sort());
});

test.each(['latest', 'retained', 'record'])(
  'a changed %s during quarantine stops removal before destroying the recovery point', change => {
    const { base, data, save, catalog, location, verify, attach } = fixture();
    const hash = attach();
    const old = save();
    const retained = save();
    const latest = save();
    const folder = location(old);
    const rename = fs.renameSync;
    let staged = '';
    const move = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (from !== folder) return;
      staged = String(to);
      if (change === 'record') {
        const dir = join(data, 'automatic-backups');
        rename(join(dir, fs.readdirSync(dir)[0]!, old.name + '.json'), join(base, 'record'));
      } else {
        const target = location(change === 'latest' ? latest : retained);
        fs.writeFileSync(join(target, 'attachments', hash), 'changed');
      }
    });
    try { expect(() => catalog.prune(2, verify)).toThrow(); } finally { move.mockRestore(); }
    expect(staged).not.toBe('');
    verify(fs.existsSync(folder) ? folder : staged);
  },
);

test('an interrupted prune leaves an unambiguous alert and never takes a second copy', () => {
  const { save, catalog, root, location, verify, attach } = fixture();
  attach();
  const old = save();
  const latest = save();
  const unlink = fs.unlinkSync;
  const failure = vi.spyOn(fs, 'unlinkSync').mockImplementation(path => {
    if (String(path).includes('.prism-pruning-')) throw new Error('interrupted');
    unlink(path);
  });
  try { expect(() => catalog.prune(1, verify)).toThrow('interrupted'); } finally { failure.mockRestore(); }
  const residual = fs.readdirSync(root).find(name => name.startsWith('.prism-pruning-'));
  expect(residual).toBeTruthy();
  verify(join(root, residual!, old.name));
  verify(location(latest));
  expect(catalog.list()).toEqual({ items: [latest], invalid: 1 });
  save();
  expect(() => catalog.prune(1, verify)).toThrow();
  verify(location(latest));
});
