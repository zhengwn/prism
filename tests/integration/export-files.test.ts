import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { Documents, type DocumentStore } from '../../packages/core/src/index.js';
import { openStorage } from '../../packages/database/src/index.js';
import { ExportConflict, exportDirectory, exportKey, publishMarkdown } from '../../apps/server/src/export-files.js';
import { startExports } from '../../apps/server/dist/export-service.js';

function setup() {
  const folder = fs.mkdtempDisposableSync(join(fs.realpathSync(tmpdir()), 'prism-export-'));
  const root = join(folder.path, 'plain');
  const data = join(folder.path, 'instance');
  const storage = openStorage(data);
  const owner = 'owner';
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const store = storage.documents;
  const docs = new Documents(store);
  const add = (title: string, parentId: string | null = null, markdown = '') => docs.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, title, parentId, markdown,
  });
  const change = (id: string, baseVersion: number, fields: object) =>
    docs.write(owner, id, { requestId: randomUUID(), baseVersion, ...fields });
  const ledger = () => store.delivery.ledger(exportKey(root))!;
  const output = (id: string) => join(root, ledger().files.find(item => item.path.endsWith('--' + id + '.md'))!.path);
  const sync = (force = false) => publishMarkdown(store, owner, root, force);
  onTestFinished(() => { docs.attachments.close(); storage.close(); folder.remove(); });
  return { owner, docs, store, data, root, add, change, ledger, output, sync };
}

test('the worker and offline export both use the selected instance origin for full pinned links', async () => {
  const { data, root, add, change, store, output } = setup();
  const origin = 'https://local.example.invalid';
  const doc = add('Decision', null, 'First version');
  const relative = 'history/documents/' + doc.id + '/v1.md';
  const pin = '/#doc/' + doc.id + '/revisions/1';
  const report = add('Report', null, '[original](' + origin + pin + ')');
  change(doc.id, 1, { markdown: 'Second version' });
  const service = startExports(data, join(dirname(root), 'web'), root, store.delivery, () => true, origin);
  await service.stop();
  expect(service.status().state).toBe('current');
  expect(fs.readFileSync(join(root, relative), 'utf8')).toContain('First version');
  expect(fs.readFileSync(output(report.id), 'utf8')).toContain(relative);
  const rebuild = (config: NodeJS.ProcessEnv, ...args: string[]) => spawnSync(process.execPath, ['apps/server/dist/maintenance.js', 'export', ...args], {
    env: { PRISM_SERVER_DATA_DIR: data, PRISM_EXPORT_DIR: root, ...config }, timeout: 10000, encoding: 'utf8',
  });
  expect(rebuild({ PRISM_HTTPS_ORIGIN: origin }).status).toBe(0);
  expect(fs.readFileSync(output(report.id), 'utf8')).toContain(relative);
  change(report.id, 1, { markdown: '[original](http://127.0.0.1:8789' + pin + ')' });
  expect(rebuild({ PRISM_SERVER_PORT: '8789' }).status).toBe(0);
  expect(fs.readFileSync(output(report.id), 'utf8')).toContain(relative);
  change(report.id, 2, { markdown: '[original](http://127.0.0.1:5173' + pin + ')' });
  expect(rebuild({ PRISM_SERVER_PORT: '8789' }, '--vite').status).toBe(0);
  expect(fs.readFileSync(output(report.id), 'utf8')).toContain(relative);
});

test('incremental publication preserves unmodified files, handles renames and removes only managed obsolete paths', () => {
  const { root, add, change, output, sync, ledger, docs, owner } = setup();
  const project = add('Atlas');
  const article = add('Instructions', project.id, 'old body');
  const other = add('Other');
  const from = add('References', null, '[steps](#doc/' + article.id + ')');
  expect(fs.existsSync(root)).toBe(false);
  expect(sync().changed).toBe(5);
  expect(sync().changed).toBe(0);
  const stable = fs.statSync(output(other.id)).ino;
  const original = output(article.id);
  const custom = join(dirname(original), 'outside.txt');
  fs.writeFileSync(custom, 'external');
  change(article.id, 1, { markdown: 'new body' });
  expect(sync().changed).toBeGreaterThan(0);
  expect(fs.readFileSync(original, 'utf8')).toContain('new body');
  change(project.id, 1, { title: 'Renamed' });
  sync();
  expect(fs.existsSync(original)).toBe(false);
  expect(fs.readFileSync(output(from.id), 'utf8')).toContain('Renamed');
  expect(fs.statSync(output(other.id)).ino).toBe(stable);
  const latest = output(article.id);
  const { baseVersion, treeVersion, sourceVersion, previewToken } = docs.trash.preview(owner, project.id, 'trash');
  docs.trash.apply(owner, project.id, { requestId: randomUUID(), operation: 'trash', baseVersion, treeVersion, sourceVersion, previewToken });
  sync();
  expect(fs.existsSync(latest)).toBe(false);
  expect(ledger().files.some(item => item.path.includes(article.id))).toBe(false);
  expect(fs.readFileSync(custom, 'utf8')).toBe('external');
  expect(sync(true).changed).toBe(3);
});

test('non-ASCII directories, titles and fixed references survive publication and incremental renames', () => {
  const { owner, store, root, add, change } = setup();
  const directory = join(dirname(root), '私有副本');
  const sync = () => publishMarkdown(store, owner, directory);
  const parent = add('Cafe\u0301 项目');
  const article = add('한글', parent.id, '### 使用范围\n\n首次测试。');
  const report = add('报告', null, '[实时](#doc/' + article.id + ') [原件](#doc/' + article.id + '/revisions/1)');
  function check() {
    const entries = store.delivery.ledger(exportKey(directory))!.files;
    const reportPath = join(directory, entries.find(item => item.path.endsWith('--' + report.id + '.md'))!.path);
    const markdown = fs.readFileSync(reportPath, 'utf8');
    const read = (pattern: RegExp) => fs.readFileSync(join(dirname(reportPath), decodeURIComponent(markdown.match(pattern)![1]!)), 'utf8');
    expect(read(/\[原件\]\(([^)]+)\)/)).toContain('首次测试。');
    return read(/\[实时\]\(([^)]+)\)/);
  }
  sync();
  expect(check()).toContain('首次测试。');
  change(article.id, 1, { markdown: '最新测试。' });
  change(parent.id, 1, { title: 'CAFÉ 项目' });
  sync();
  expect(check()).toContain('最新测试。');
  expect(sync().changed).toBe(0);
});

test('external edits are neither replaced nor deleted, including during a full rebuild or a path change', () => {
  const { root, add, change, output, ledger, sync } = setup();
  const page = add('External');
  const update = add('Intact');
  sync();
  const previous = ledger();
  const path = output(page.id);
  const original = fs.readFileSync(path);
  fs.writeFileSync(path, 'edited copy');
  change(update.id, 1, { markdown: 'pending' });
  expect(() => sync()).toThrow(ExportConflict);
  expect(() => sync(true)).toThrow(ExportConflict);
  expect(fs.readFileSync(output(update.id), 'utf8')).not.toContain('pending');
  change(page.id, 1, { title: 'Renamed' });
  expect(() => sync()).toThrow(ExportConflict);
  expect(ledger()).toEqual(previous);
  expect(fs.readFileSync(path, 'utf8')).toBe('edited copy');
  fs.renameSync(path, join(root, 'safe.txt'));
  fs.writeFileSync(path, original);
  sync();
  expect(fs.readFileSync(join(root, 'safe.txt'), 'utf8')).toBe('edited copy');
  expect(fs.readFileSync(output(update.id), 'utf8')).toContain('pending');
});

test('rejects non-dedicated directories, traversal by symlink, hardlinks and late path collisions', () => {
  const { data, root, add, output, sync } = setup();
  for (const destination of ['', '/', '.', data, join(data, 'copy'), dirname(data)]) {
    expect(() => exportDirectory(destination, [data])).toThrow();
  }
  expect(exportDirectory(root, [data])).toBe(root);
  const page = add('Note');
  fs.mkdirSync(root);
  const index = join(root, 'index.md');
  fs.writeFileSync(index, 'foreign');
  expect(() => sync()).toThrow(ExportConflict);
  fs.renameSync(index, join(data, 'foreign'));
  sync();
  const file = output(page.id);
  fs.linkSync(file, join(data, 'hardlink'));
  expect(() => sync()).toThrow(ExportConflict);
  fs.unlinkSync(join(data, 'hardlink'));
  fs.renameSync(dirname(file), join(data, 'old-directory'));
  fs.symlinkSync(data, dirname(file), 'dir');
  expect(() => sync(true)).toThrow(ExportConflict);
  expect(fs.readFileSync(join(data, 'foreign'), 'utf8')).toBe('foreign');
});

test('interruptions roll back changes and an obsolete worker cannot replace a later revision', () => {
  const { owner, root, add, output, change, sync, ledger, store } = setup();
  const page = add('Note', null, 'before');
  sync();
  const before = ledger();
  change(page.id, 1, { markdown: 'during' });
  const interrupted: DocumentStore = {
    ...store, delivery: { ...store.delivery, commit(_dest, _version, _manifest, publish) {
      publish?.();
      throw new Error('write interrupted');
    } },
  };
  expect(() => publishMarkdown(interrupted, owner, root)).toThrow('write interrupted');
  expect(fs.readFileSync(output(page.id), 'utf8')).toContain('before');
  expect(ledger()).toEqual(before);
  const stale: DocumentStore = {
    ...store, delivery: { ...store.delivery, commit(...args) {
      change(page.id, 2, { markdown: 'after' });
      store.delivery.commit(...args);
    } },
  };
  expect(() => publishMarkdown(stale, owner, root)).toThrow('Export generation changed');
  expect(ledger()).toEqual(before);
  sync();
  expect(fs.readFileSync(output(page.id), 'utf8')).toContain('after');
  expect(fs.readdirSync(root).filter(s => s.startsWith('.prism-'))).toEqual([]);
});

test('interrupted staging never publishes a damaged attachment or rolls back the independent document save', () => {
  const { add, docs, owner, change, store, root, sync, ledger } = setup();
  const page = add('With file');
  sync();
  const saved = ledger();
  const upload = docs.attachments.upload(owner, { id: randomUUID(), name: 'scan.pdf', offset: 0, size: 3 }, Buffer.from('abc'));
  const updated = change(page.id, 1, { uploadIds: [upload.id] });
  const failing: DocumentStore = { ...store, delivery: { ...store.delivery, read() { throw new Error('disk full'); } } };
  expect(() => publishMarkdown(failing, owner, root)).toThrow('disk full');
  expect(ledger()).toEqual(saved);
  expect(docs.read(owner, page.id)).toEqual(updated);
  sync();
  const file = ledger().files.find(item => item.path.startsWith('attachments/'))!;
  expect(fs.readFileSync(join(root, file.path), 'utf8')).toBe('abc');
});

test('interrupted first publication removes only newly created empty folders and allows a retry', () => {
  const { root, owner, store, add, sync } = setup();
  add('Child', add('Project').id);
  const interrupted: DocumentStore = {
    ...store, delivery: { ...store.delivery, commit(_key, _generation, _files, publish) {
      publish?.();
      throw new Error('interruption');
    } },
  };
  expect(() => publishMarkdown(interrupted, owner, root)).toThrow('interruption');
  expect(fs.readdirSync(root)).toEqual([]);
  expect(sync().files).toBe(3);
  fs.mkdirSync(join(root, '.prism-abandoned'));
  expect(() => sync()).toThrow(ExportConflict);
  expect(() => sync(true)).toThrow(ExportConflict);
});

test('an outside writer during rollback cannot prevent other changed files being restored', () => {
  const { root, owner, store, add, output, change, sync } = setup();
  const a = add('A', null, 'original A');
  const b = add('B', null, 'original B');
  sync();
  change(a.id, 1, { markdown: 'new A' });
  change(b.id, 1, { markdown: 'new B' });
  const interrupted: DocumentStore = {
    ...store, delivery: { ...store.delivery, commit(_key, _generation, _files, publish) {
      publish?.();
      fs.writeFileSync(output(b.id), 'outside change');
      throw new Error('interruption');
    } },
  };
  expect(() => publishMarkdown(interrupted, owner, root)).toThrow(ExportConflict);
  expect(fs.readFileSync(output(b.id), 'utf8')).toBe('outside change');
  expect(fs.readFileSync(output(a.id), 'utf8')).toContain('original A');
  expect(() => sync()).toThrow(ExportConflict);
});

test('a late edit through the displaced descriptor survives publication and blocks retry until isolated', () => {
  const { owner, store, root, add, output, change, sync, ledger } = setup();
  const page = add('原件', null, '旧正文');
  const other = add('另一篇', null, '原内容');
  const stable = add('无需改写');
  sync();
  const inode = fs.statSync(output(stable.id)).ino;
  const old = fs.openSync(output(page.id), 'r+');
  change(page.id, 1, { markdown: '新版正文' });
  change(other.id, 1, { markdown: '已更新' });
  const concurrent: DocumentStore = {
    ...store, delivery: { ...store.delivery, commit(key, generation, entries, publish) {
      store.delivery.commit(key, generation, entries, () => {
        publish?.();
        fs.ftruncateSync(old, 0);
        fs.writeFileSync(old, '外部编辑器刚保存的内容');
        fs.fsyncSync(old);
      });
    } },
  };
  try {
    expect(() => publishMarkdown(concurrent, owner, root)).toThrow(ExportConflict);
  } finally {
    fs.closeSync(old);
  }
  expect(ledger().generation).toBe(store.delivery.generation());
  expect(fs.readFileSync(output(page.id), 'utf8')).toContain('新版正文');
  expect(fs.readFileSync(output(other.id), 'utf8')).toContain('已更新');
  expect(fs.statSync(output(stable.id)).ino).toBe(inode);
  const directory = join(root, fs.readdirSync(root).find(name => name.startsWith('.prism-'))!);
  const names = fs.readdirSync(directory);
  expect(names).toHaveLength(1);
  expect(fs.readFileSync(join(directory, names[0]!), 'utf8')).toBe('外部编辑器刚保存的内容');
  change(other.id, 2, { markdown: '后续修改' });
  expect(() => sync()).toThrow(ExportConflict);
  expect(() => sync(true)).toThrow(ExportConflict);
  const isolated = join(dirname(root), '外部编辑');
  fs.renameSync(directory, isolated);
  sync();
  expect(fs.readFileSync(output(other.id), 'utf8')).toContain('后续修改');
  expect(fs.readFileSync(join(isolated, names[0]!), 'utf8')).toBe('外部编辑器刚保存的内容');
  expect(sync().changed).toBe(0);
});

test('failure cleanup preserves a foreign replacement of the staged file and any unrelated entries', () => {
  const { owner, store, root, add, output, change, sync } = setup();
  const page = add('Project', null, 'before');
  sync();
  change(page.id, 1, { markdown: 'after' });
  let collision = '';
  const interrupted: DocumentStore = {
    ...store, delivery: { ...store.delivery, commit() {
      const directory = join(root, fs.readdirSync(root).find(name => name.startsWith('.prism-'))!);
      collision = join(directory, fs.readdirSync(directory).find(name => name.startsWith('new-'))!);
      fs.renameSync(collision, join(directory, 'kept'));
      fs.writeFileSync(collision, 'foreign');
      fs.writeFileSync(join(directory, 'unrelated'), 'untouched');
      throw new Error('interrupted');
    } },
  };
  expect(() => publishMarkdown(interrupted, owner, root)).toThrow(ExportConflict);
  expect(fs.readFileSync(collision, 'utf8')).toBe('foreign');
  expect(fs.readFileSync(join(dirname(collision), 'unrelated'), 'utf8')).toBe('untouched');
  expect(fs.readFileSync(output(page.id), 'utf8')).toContain('before');
  expect(() => sync()).toThrow(ExportConflict);
  fs.renameSync(dirname(collision), join(dirname(root), 'isolated'));
  expect(sync().changed).toBeGreaterThan(0);
  expect(fs.readFileSync(output(page.id), 'utf8')).toContain('after');
});

test('rollback does not unlink a different file even if its bytes match the installed copy', () => {
  const { owner, store, root, add, output, change, sync } = setup();
  const page = add('Replaced', null, 'original');
  const other = add('Restore', null, 'unchanged');
  sync();
  change(page.id, 1, { markdown: 'replacement' });
  change(other.id, 1, { markdown: 'will roll back' });
  const name = output(page.id);
  let externalInode: number | undefined;
  const interrupted: DocumentStore = {
    ...store, delivery: { ...store.delivery, commit(_key, _generation, _files, publish) {
      publish?.();
      const moved = join(root, 'outside.txt');
      fs.renameSync(name, moved);
      fs.copyFileSync(moved, name);
      externalInode = fs.statSync(name).ino;
      throw new Error('interrupted');
    } },
  };
  expect(() => publishMarkdown(interrupted, owner, root)).toThrow(ExportConflict);
  expect(fs.statSync(name).ino).toBe(externalInode);
  expect(fs.readFileSync(name, 'utf8')).toContain('replacement');
  expect(fs.readFileSync(output(other.id), 'utf8')).toContain('unchanged');
  expect(() => sync()).toThrow(ExportConflict);
});

test('confirmations refresh the exported revision without carrying forward after edits', () => {
  const { root, owner, store, docs, add, sync, output } = setup();
  const page = add('Confirmed', null, 'remember the boundary');
  const old = sync();
  const current = docs.reviews.confirm(owner, page.id, { requestId: randomUUID(), baseVersion: 1 });
  const status = sync();
  expect(status.generation).toBeGreaterThan(old.generation);
  expect(fs.readFileSync(output(page.id), 'utf8')).toContain(new Date(current.confirmedAt).toISOString());
  docs.write(owner, page.id, { requestId: randomUUID(), baseVersion: 1, markdown: 'updated' });
  publishMarkdown(store, owner, root);
  expect(fs.readFileSync(output(page.id), 'utf8')).not.toContain('confirmedAt');
});
