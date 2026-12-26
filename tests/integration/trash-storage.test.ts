import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { Agents, Documents } from '../../packages/core/src/index.js';
import { backupStorage, openStorage, restoreStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';

function fixture() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'prism-trash-'));
  const dir = temp.path;
  const storage = openStorage(dir);
  const db = new Database(join(dir, 'prism.db'));
  onTestFinished(() => {
    db.close();
    storage.close();
    temp.remove();
  });
  const owner = 'owner';
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const store = storage.documents;
  const library = store.library(owner)!;
  const docs = new Documents(store);
  const agents = new Agents(storage.agents);
  const add = (title: string, parentId: string | null = null, markdown = '') =>
    docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title, parentId, markdown });
  const root = add('项目');
  const branch = add('Atlas', root.id);
  const child = add('报告', branch.id);
  const leaf = add('原文', child.id);
  const versions = () => [store.tree.version(library), store.sources.version(library)];
  return { dir, db, storage, store, library, docs, agents, owner, root, branch, child, leaf, add, versions, trash: store.trash };
}

test('each removal freezes one live subtree, and restoring a parent leaves earlier removals alone', () => {
  const { trash, library, store, root, branch, child, leaf, versions } = fixture();
  const [tree, sources] = versions();
  const step = (n: number) => expect(versions()).toEqual([tree! + n, sources! + n]);
  trash.move(library, child.id, 100);
  step(1);
  trash.move(library, root.id, 200);
  step(2);
  expect(trash.list(library)).toEqual([
    { id: root.id, title: root.title, parentId: null, version: 1, deletedAt: 200, count: 2 },
    { id: child.id, title: child.title, parentId: branch.id, version: 1, deletedAt: 100, count: 2 },
  ]);
  expect(trash.root(library, leaf.id)).toBe(child.id);
  expect(trash.root(library, branch.id)).toBe(root.id);
  expect(() => trash.move(library, branch.id, 300)).toThrow();
  expect(() => trash.restore(library, leaf.id)).toThrow();
  expect(() => trash.restore(library, child.id)).toThrow(/parent first/);
  expect(store.tree.snapshot(library).nodes).toEqual([]);
  step(2);
  trash.restore(library, root.id);
  step(3);
  expect(store.read(library, branch.id)).toEqual(branch);
  expect(store.read(library, child.id)).toBeUndefined();
  expect(store.children(library, root.id, null, 5)).toMatchObject([{ id: branch.id, hasChildren: false }]);
  expect(trash.root(library, branch.id)).toBeUndefined();
  expect(trash.root(library, leaf.id)).toBe(child.id);
  trash.restore(library, child.id);
  step(4);
  expect(trash.list(library)).toEqual([]);
  expect(store.read(library, leaf.id)).toEqual(leaf);
  expect(store.children(library, root.id, null, 5)).toMatchObject([{ id: branch.id, hasChildren: true }]);
});

test('live reads, cursor checks, grants and writes cannot use a removed member, even with a known ID', () => {
  const { db, docs, store, agents, owner, library, root, branch, child, leaf, trash, add } = fixture();
  db.exec("INSERT INTO users(id,username,credential) VALUES ('other','other','disabled')");
  const other = store.library('other')!;
  store.transaction(() => {
    store.append(other, { ...child, authorId: 'other', title: '同 ID', parentId: null }, randomUUID(), 'synthetic', 'other', null);
    store.references.index(other, child.id, 1);
  });
  const connection = agents.create(owner, { name: 'Reviewer', rootId: branch.id, access: 'write' });
  const agent = agents.authenticate(connection.apiKey);
  const write = { requestId: 'edit', baseVersion: 1, append: '关键字' };
  const second = docs.write(agent, child.id, write);
  const independent = add('独立入口');
  store.tree.setPermission(library, independent.id, connection.connection.id, 'read');
  trash.move(library, branch.id, 1);
  expect(store.read(library, child.id, 1)).toBeUndefined();
  expect(store.history(library, child.id, null, 30)).toEqual([]);
  expect(store.children(library, branch.id, null, 5)).toEqual([]);
  expect(store.summaries(library, [branch.id, child.id])).toEqual([]);
  expect(store.search(library, [child.id], '关键字', null, 1)).toEqual([]);
  expect(store.tree.snapshot(library).nodes.map(item => item.id)).toEqual([root.id, independent.id]);
  expect(store.tree.snapshot(library).rules.map(rule => rule.documentId)).toEqual([independent.id]);
  expect(store.tree.topology(library, connection.connection.id).map(item => item.id)).toEqual([root.id, independent.id]);
  expect(docs.lookup(owner, { query: child.title }).items).toEqual([]);
  expect(() => docs.history(owner, child.id, {})).toThrow('missing');
  expect(() => docs.revision(owner, child.id, '1')).toThrow('missing');
  expect(() => docs.list(owner, { after: branch.id, parentId: root.id })).toThrow('missing');
  expect(() => docs.write(agent, child.id, write)).toThrow('missing');
  expect(() => add('不能添加', leaf.id)).toThrow('missing');
  expect(() => store.tree.move(library, child.id, null)).toThrow(/trash/);
  expect(() => store.tree.move(library, independent.id, child.id)).toThrow(/trash/);
  expect(() => store.tree.setPermission(library, child.id, connection.connection.id, 'write')).toThrow();
  expect(() => agents.create(owner, { name: 'Another', rootId: leaf.id })).toThrow('missing');
  expect(() => agents.approveOAuth(owner, { name: 'OAuth', rootId: branch.id }, 'client', 'grant')).toThrow('missing');
  expect(docs.list(agent, {}).items.map(item => item.id)).toEqual([independent.id]);
  expect(agents.list(owner)).toMatchObject([{ rootId: branch.id, rootTrashed: true, rootTitle: '' }]);
  expect(trash.list(other)).toEqual([]);
  expect(trash.root(other, child.id)).toBeUndefined();
  expect(store.read(other, child.id)?.title).toBe('同 ID');
  expect(() => trash.restore(other, branch.id)).toThrow();
  agents.revoke(owner, connection.connection.id);
  trash.restore(library, branch.id);
  expect(agents.list(owner)[0]?.rootTitle).toBe(branch.title);
  expect(agents.list(owner)[0]).not.toHaveProperty('rootTrashed');
  expect(() => docs.read(agent, child.id)).toThrow('unauthorized');
  expect(docs.read(owner, child.id)).toEqual(second);
  expect(store.tree.snapshot(library).rules).toEqual([]);
});

test('a rolled-back restoration sees the live access projection without persisting it or reactivating a grant', () => {
  const { store, library, docs, agents, owner, root, branch, child, leaf, trash, versions } = fixture();
  const direct = agents.create(owner, { rootId: branch.id, name: 'Direct' });
  store.tree.setPermission(library, child.id, direct.connection.id, 'none');
  trash.move(library, branch.id, 1);
  const ancestor = agents.create(owner, { rootId: root.id, name: 'Ancestor' });
  const old = agents.authenticate(direct.apiKey);
  const later = agents.authenticate(ancestor.apiKey);
  const version = versions();
  expect(() => store.transaction(() => {
    trash.restore(library, branch.id);
    expect(store.tree.snapshot(library).agents).toHaveLength(2);
    expect(docs.read(later, leaf.id).id).toBe(leaf.id);
    expect(docs.read(old, branch.id).id).toBe(branch.id);
    expect(() => docs.read(old, leaf.id)).toThrow('missing');
    throw new Error('preview only');
  })).toThrow('preview only');
  expect(versions()).toEqual(version);
  expect(trash.list(library)).toMatchObject([{ id: branch.id, count: 3 }]);
  expect(docs.list(old, {}).items).toEqual([]);
  expect(() => docs.read(later, child.id)).toThrow('missing');
});

test('removal filters both ends of links and hides document files without withdrawing independent sources', () => {
  const { dir, docs, agents, owner, store, library, branch, child, trash, add } = fixture();
  const reader = agents.create(owner, { rootId: branch.id, name: 'Collector' });
  const agent = agents.authenticate(reader.apiKey);
  const upload = { id: randomUUID(), name: '手稿.txt', size: 3, offset: 0 };
  docs.attachments.upload(owner, upload, Buffer.from('abc'));
  const source = docs.sources.write(owner, null, {
    title: '资料', text: '证据', documentId: child.id, documentVersion: 1, requestId: randomUUID(),
    baseVersion: 0, uploadIds: [upload.id],
  });
  const linked = add('索引', null, '[报告](#doc/' + child.id + ')');
  const citation = { sourceId: source.id, snapshot: 1, locator: '第一段' };
  const report = docs.write(owner, child.id, {
    requestId: randomUUID(), baseVersion: 1, uploadIds: [upload.id], citation,
    markdown: '# 结论\n\n[索引](#doc/' + linked.id + ')',
  });
  const sourceFile = docs.sources.read(owner, source.id).attachments[0]!;
  const docFile = report.attachments![0]!;
  expect(docFile.sha256).toBe(sourceFile.sha256);
  const refs = store.references;
  const before = docs.references(owner, linked.id);
  expect(before.links).toHaveLength(1);
  expect(before.backlinks).toHaveLength(1);
  trash.move(library, child.id, 5);
  expect(refs.anchors(library, child.id, 2)).toEqual([]);
  expect(refs.links(library, child.id, 2)).toEqual([]);
  expect(refs.links(library, linked.id, 1)).toEqual([]);
  expect(refs.target(library, child.id, 2)).toBeUndefined();
  expect(refs.backlinks(library, child.id, null)).toEqual([]);
  expect(refs.backlinks(library, linked.id, null)).toEqual([]);
  expect(docs.references(owner, linked.id)).toMatchObject({ links: [], backlinks: [] });
  expect(store.sources.citations(library, child.id, 2)).toEqual([]);
  expect(store.sources.sourceIds(library, child.id)).toEqual([]);
  expect(store.sources.documentIds(library, source.id)).toEqual([]);
  expect(store.attachments.get(library, docFile.id)).toBeUndefined();
  expect(store.attachments.list(library, 'document', child.id, 2)).toEqual([]);
  for (const actor of [owner, agent]) {
    expect(docs.sources.read(actor, source.id)).toMatchObject({ text: '证据', documents: [], attachments: [sourceFile] });
    expect(() => docs.attachments.file(actor, docFile.id)).toThrow('missing');
    expect(Buffer.from(docs.attachments.read(actor, sourceFile.id, 0, 3).bytes).toString()).toBe('abc');
  }

  const restoredDir = join(dir, 'restored');
  restoreStorage(backupStorage(dir), restoredDir);
  const restored = openStorage(restoredDir);
  try {
    const recovered = new Documents(restored.documents);
    expect(restored.documents.trash.list(library)).toEqual(trash.list(library));
    expect(() => recovered.read(owner, child.id)).toThrow('missing');
    restored.documents.trash.restore(library, child.id);
    expect(recovered.read(owner, child.id)).toEqual(report);
    expect(recovered.revision(owner, child.id, '1')).toMatchObject(child);
    expect(recovered.references(owner, linked.id)).toEqual(before);
    expect(recovered.sources.read(owner, source.id).documents).toEqual([{ id: child.id, title: child.title }]);
    expect(Buffer.from(recovered.attachments.read(owner, docFile.id, 0, 3).bytes).toString()).toBe('abc');
    expect(() => new Agents(restored.agents).authenticate(reader.apiKey)).toThrow('unauthorized');
    expect(trash.root(library, child.id)).toBe(child.id);
  } finally {
    restored.close();
  }
});

test('an interrupted batch changes neither counters nor member visibility', () => {
  const { store, db, library, branch, child, trash, versions } = fixture();
  const before = versions();
  db.exec(`CREATE TRIGGER stop_member BEFORE INSERT ON trash_members
    WHEN NEW.document_id<>NEW.root_id BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  expect(() => trash.move(library, branch.id, 1)).toThrow(/interrupted/);
  expect(trash.list(library)).toEqual([]);
  expect(store.read(library, child.id)).toEqual(child);
  expect(versions()).toEqual(before);
  db.exec('DROP TRIGGER stop_member');
  trash.move(library, branch.id, 2);
  const moved = versions();
  expect(() => db.prepare('DELETE FROM trash_members WHERE document_id=?').run(child.id)).toThrow(/whole batch/);
  expect(() => store.transaction(() => {
    trash.restore(library, branch.id);
    throw new Error('cancel');
  })).toThrow('cancel');
  expect(versions()).toEqual(moved);
  expect(trash.root(library, child.id)).toBe(branch.id);
});

test('backup and restore reject a partial batch even when all physical foreign keys are valid', () => {
  const { dir, db, library, branch, leaf, trash } = fixture();
  trash.move(library, branch.id, 1);
  const folder = backupStorage(dir);
  const file = join(folder, 'snapshot.sqlite');
  const copy = new Database(file);
  try {
    for (const target of [db, copy]) {
      target.exec('DROP TRIGGER restore_whole_batch');
      target.prepare('DELETE FROM trash_members WHERE document_id=?').run(leaf.id);
      expect(target.prepare('PRAGMA foreign_key_check').get()).toBeUndefined();
    }
  } finally {
    copy.close();
  }
  expect(() => backupStorage(dir)).toThrow(/trash membership/);
  writeFileSync(join(folder, 'sha256'), createHash('sha256').update(readFileSync(file)).digest('hex') + '\n');
  const destination = join(dir, 'bad');
  expect(() => restoreStorage(folder, destination)).toThrow(/trash membership/);
  expect(existsSync(join(destination, 'prism.db'))).toBe(false);
});
