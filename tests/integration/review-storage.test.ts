import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { Proposal } from '../../packages/contracts/src/index.js';
import { agentStore } from '../../packages/database/src/agents.js';
import { reviewStore } from '../../packages/database/src/reviews.js';
import { backupStorage, openStorage, restoreStorage, upgradeStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { schemaFourteen } from './storage-schema.js';

const original = '# 🧭\r\n\r\n段落\r\n\r\n尾段';
const updated = original.replace('段落', '精确替换');
const child: Proposal = {
  id: 'new', documentId: 'root', baseVersion: 1, kind: 'child', title: 'child', markdown: '仅供审阅',
  agentId: 'reviewer', agentName: '建议者', createdAt: 10, status: 'pending',
};

function fixture() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'prism-reviews-'));
  const dir = temp.path;
  const storage = openStorage(dir);
  const db = new Database(join(dir, 'prism.db'));
  const close = () => {
    if (db.isOpen) db.close();
    storage.close();
  };
  onTestFinished(() => { close(); temp.remove(); });
  storage.auth.createOwner('owner', 'Tester', 'disabled');
  db.exec("INSERT INTO users(id,username,credential) VALUES ('other','other','disabled')");
  const { agents, documents: docs } = storage;
  const { reviews, transaction } = docs;
  const library = docs.library('owner')!;
  const foreign = docs.library('other')!;
  function append(id: string, version: number, markdown: string, agent: string | null = null,
      parentId: string | null = null, updatedAt = version, restore?: number) {
    docs.append(library, {
      id, version, title: id, markdown, parentId, createdAt: 1, updatedAt, authorId: agent ?? 'owner',
    }, randomUUID(), 'synthetic', 'owner', agent);
    docs.references.index(library, id, version, restore);
    if (restore !== undefined) docs.recordRestore(library, id, version, restore, '更正');
  }
  transaction(() => append('root', 1, original));
  agents.create('owner', 'writer', 'root', '修订者', 'write', 'writer-key', 1, null);
  const create = () => agents.create('owner', 'reviewer', 'root', '建议者', 'read', 'first-key', 2, null, true);
  const anchorId = docs.references.anchors(library, 'root', 1).find(a => a.kind === 'paragraph')!.id;
  const edit: Proposal = {
    id: 'edit', documentId: 'root', baseVersion: 1, kind: 'paragraph', anchorId,
    before: '段落', markdown: '精确替换', agentId: 'reviewer', agentName: '建议者', createdAt: 10, status: 'pending',
  };
  const save = (proposal: Proposal) => transaction(() => reviews.save(library, proposal));
  function accept() {
    transaction(() => {
      append('child', 1, child.markdown, 'reviewer', 'root', 15);
      reviews.decide(library, child.id, 'accepted', 15, { documentId: 'child', version: 1 });
    });
  }
  return { dir, db, close, library, foreign, agents, docs, reviews, transaction, append, create, edit, save, accept };
}

test('suggestion privileges are opt-in for read-only API keys, retained on rotation and inactive after revocation', () => {
  const { create, agents, reviews, library, foreign } = fixture();
  for (const [id, access, oauth] of [['a', 'write', null], ['b', 'create', null], ['c', 'read', 'client']] as const) {
    expect(() => agents.create('owner', id, 'root', 'test', access, id, 1, oauth, true)).toThrow();
  }
  expect(agents.create('owner', 'oauth', 'root', '客户端', 'read', 'oauth', 2, 'client')).not.toHaveProperty('suggestOnly');
  expect(agents.grant('writer-key')).not.toHaveProperty('suggestOnly');
  expect(reviews.active(library, 'writer')).toBe(false);
  const agent = create();
  expect(agent).toMatchObject({ suggestOnly: true, access: 'read' });
  expect(agents.list('owner')).toContainEqual(agent);
  expect(agents.grant('first-key')).toMatchObject({ suggestOnly: true });
  expect(agents.replace('owner', 'reviewer', 'second-key', null)).toEqual(agent);
  expect(agents.grant('first-key')).toBeUndefined();
  expect(agents.grant('second-key')).toMatchObject({ suggestOnly: true });
  expect(reviews.active(library, 'reviewer')).toBe(true);
  expect(reviews.active(foreign, 'reviewer')).toBe(false);
  expect(agents.replace('owner', 'reviewer', null, 8)).toMatchObject({ suggestOnly: true, revokedAt: 8 });
  expect(reviews.active(library, 'reviewer')).toBe(false);
  expect(agents.grant('second-key')).toBeUndefined();
});

test('suggestions remain outside history, search and export; a rejection cannot be replaced by acceptance', () => {
  const { create, save, reviews, library, foreign, docs, edit, transaction, agents } = fixture();
  create();
  const generation = docs.delivery.generation();
  save(child);
  save(edit);
  save({ ...child, id: 'later', createdAt: 11 });
  expect(reviews.list(library, 'pending', null, 2).map(p => p.id)).toEqual(['later', 'new']);
  expect(reviews.list(library, 'pending', 'new', 10)).toEqual([edit]);
  expect(reviews.list(foreign, 'pending', null, 1)).toEqual([]);
  expect(reviews.get(foreign, child.id)).toBeUndefined();
  expect(reviews.get(library, child.id)).toEqual(child);
  expect(docs.history(library, 'root', null, 3)).toHaveLength(1);
  expect(docs.searchIndex.candidates(library, ['root'], [], ['精确替换'])).toEqual([]);
  expect(docs.children(library, 'root', null, 5)).toEqual([]);
  expect(() => save({ ...edit, id: 'bad', before: '假段落' })).toThrow(/paragraph/);
  expect(reviews.get(library, 'bad')).toBeUndefined();
  expect(() => save({ ...child, id: 'writer', agentId: 'writer' })).toThrow();
  agents.replace('owner', 'reviewer', null, 12);
  expect(() => save({ ...child, id: 'inactive' })).toThrow();
  transaction(() => reviews.decide(library, 'new', 'rejected', 13));
  expect(reviews.list(library, 'pending', 'new', 10)).toEqual([edit]);
  expect(reviews.get(library, 'new')).toEqual({ ...child, status: 'rejected', decidedAt: 13 });
  expect(() => transaction(() => reviews.decide(library, 'new', 'accepted', 14, { documentId: 'root', version: 1 }))).toThrow();
  expect(() => transaction(() => reviews.decide(library, 'edit', 'rejected', 16, { documentId: 'root', version: 1 }))).toThrow();
  expect(docs.delivery.generation()).toBe(generation);
});

test('acceptance binds the exact originating revision and rolls back invalid content with its indexes', () => {
  const { library, docs, transaction, append, reviews, create, save, edit, accept } = fixture();
  create();
  save(child);
  save(edit);
  accept();
  expect(reviews.get(library, 'new')).toEqual({
    ...child, status: 'accepted', result: { documentId: 'child', version: 1 }, decidedAt: 15,
  });
  expect(() => transaction(() => reviews.decide(library, 'new', 'rejected', 16))).toThrow();
  const result = { documentId: 'root', version: 2 };
  for (const [content, actor] of [[updated + '越界', 'reviewer'], [updated, 'writer']] as const) {
    expect(() => transaction(() => {
      append('root', 2, content, actor);
      reviews.decide(library, edit.id, 'accepted', 17, result);
    })).toThrow(/proposal history/);
    expect(docs.read(library, 'root')?.markdown).toBe(original);
    expect(reviews.get(library, edit.id)).toEqual(edit);
    expect(docs.searchIndex.candidates(library, ['root'], [], ['精确替换'])).toEqual([]);
  }
  transaction(() => {
    append('root', 2, updated, 'reviewer', null, 18);
    reviews.decide(library, edit.id, 'accepted', 18, result);
  });
  expect(reviews.changes(library, null, 'reviewer', false, null, 5)).toMatchObject([
    { documentId: 'root', version: 2, authorId: 'reviewer', suggested: true },
    { documentId: 'child', version: 1, authorId: 'reviewer', suggested: true },
  ]);
  expect(docs.read(library, 'root')).not.toHaveProperty('confirmedAt');
});

test('a confirmation records the first timestamp for that revision only, including after restoring identical content', () => {
  const { docs, transaction, reviews, library, append } = fixture();
  const confirm = (at: number) => transaction(() => reviews.confirm(library, 'root', 1, at));
  expect(confirm(3)).toBe(3);
  expect(confirm(5)).toBe(3);
  expect(docs.read(library, 'root')?.confirmedAt).toBe(3);
  transaction(() => {
    append('root', 2, updated, 'writer');
    append('root', 3, original, null, null, 8, 1);
  });
  expect(() => transaction(() => reviews.confirm(library, 'root', 2, 7))).toThrow();
  expect(docs.read(library, 'root', 1)?.confirmedAt).toBe(3);
  expect(docs.read(library, 'root')).not.toHaveProperty('confirmedAt');
  const history = docs.history(library, 'root', null, 10);
  expect(history[0]).toMatchObject({ version: 3, restoredFrom: 1, restoreReason: '更正' });
  expect(history.map(r => r.confirmedAt)).toEqual([undefined, undefined, 3]);
  expect(reviews.changes(library, null, null, false, null, 3).map(r => r.confirmedAt)).toEqual([undefined, undefined, 3]);
});

test('a stale parent prevents child acceptance and missing approval records invalidate the backup', () => {
  const { library, create, save, transaction, append, reviews, docs, accept, dir } = fixture();
  create();
  save(child);
  transaction(() => append('root', 2, updated));
  expect(() => accept()).toThrow(/decision/);
  expect(docs.read(library, 'child')).toBeUndefined();
  expect(reviews.get(library, child.id)).toEqual(child);
  transaction(() => append('root', 3, '无审核记录', 'reviewer'));
  expect(() => backupStorage(dir)).toThrow(/Unapproved/);
});

test('change cursors survive VACUUM, order equal timestamps, filter current subtrees and retain revoked authors', () => {
  const { docs, transaction, reviews, library, append, db, agents } = fixture();
  transaction(() => {
    append('peer', 1, 'peer', null, null, 2);
    append('branch', 1, 'branch', null, 'root', 4);
    append('leaf', 1, 'a', 'writer', 'branch', 7);
    append('leaf', 2, 'b', null, 'branch', 7);
    append('root', 2, updated, 'writer', null, 7);
  });
  agents.replace('owner', 'writer', null, 10);
  const changes = (root: string | null, author: string | null, latest: boolean, after: string | null = null) =>
    reviews.changes(library, root, author, latest, after, 10).map(r => [r.documentId, r.version]);
  const first = reviews.changes(library, null, null, false, null, 2);
  expect(first.map(item => item.documentId)).toEqual(['root', 'leaf']);
  const cursor = first[1]!.cursor;
  expect(JSON.parse(Buffer.from(cursor, 'base64url').toString())).toEqual([7, 'leaf', 2]);
  db.exec('VACUUM');
  expect(changes(null, null, false, cursor)).toEqual([['leaf', 1], ['branch', 1], ['peer', 1], ['root', 1]]);
  expect(changes(null, null, true)).toEqual([['root', 2], ['leaf', 2], ['branch', 1], ['peer', 1]]);
  expect(changes('branch', 'owner', false)).toEqual([['leaf', 2], ['branch', 1]]);
  expect(changes('root', 'writer', false)).toEqual([['root', 2], ['leaf', 1]]);
  expect(changes('root', 'writer', true)).toEqual([['root', 2]]);
  expect(reviews.authors(library)).toEqual([{ id: 'writer', name: '修订者' }]);
  expect(changes(null, null, false, 'garbage')).toEqual([]);
  docs.tree.move(library, 'branch', 'peer');
  expect(changes('root', null, false, cursor)).toEqual([]);
  expect(changes('peer', null, true)).toEqual([['leaf', 2], ['branch', 1], ['peer', 1]]);
  docs.trash.move(library, 'branch', 9);
  expect(changes(null, null, false, cursor)).toEqual([]);
  expect(changes(null, null, true)).toEqual([['root', 2], ['peer', 1]]);
  expect(changes('branch', null, true)).toEqual([]);
});

test('branch pagination probes children by parent without scanning unrelated document heads', () => {
  const { transaction, append, docs, library, db } = fixture();
  transaction(() => {
    append('middle', 1, 'm', null, 'root', 2);
    append('leaf', 1, 'l', null, 'middle', 2);
    for (let i = 0; i < 64; i++) append('other-' + i, 1, 'x', null, null, i + 3);
  });
  const visited = new Set<string>();
  db.function('visit_head', id => { visited.add(String(id)); return 1; });
  db.exec('CREATE TEMP VIEW live_documents AS SELECT * FROM main.live_documents WHERE visit_head(id)');
  const store = reviewStore(db);
  const first = store.changes(library, 'root', null, false, null, 2);
  expect(first.map(row => row.documentId)).toEqual(['middle', 'leaf']);
  const cursor = first[1]!.cursor;
  expect(store.changes(library, 'root', null, false, cursor, 2).map(row => row.documentId)).toEqual(['root']);
  expect(visited).toEqual(new Set(['root', 'middle', 'leaf']));
  docs.tree.move(library, 'leaf', 'other-0');
  expect(store.changes(library, 'root', null, false, cursor, 2)).toEqual([]);
});

test('leaf changes keep time order and cursors when the history grows past one hundred versions', () => {
  const { transaction, append, docs, reviews, library } = fixture();
  transaction(() => {
    for (let version = 1; version <= 100; version++) {
      append('leaf', version, 'sample', version % 2 ? 'writer' : null, 'root', 20);
    }
  });
  const list = (after: string | null = null) => reviews.changes(library, 'leaf', null, false, after, 3);
  const first = list();
  expect(first.map(item => item.version)).toEqual([100, 99, 98]);
  const after = first[2]!.cursor;
  expect(list(after).map(item => item.version)).toEqual([97, 96, 95]);
  expect(reviews.changes(library, 'leaf', 'writer', true, null, 3)).toEqual([]);
  expect(reviews.changes(library, 'leaf', 'writer', false, null, 3).map(item => item.version)).toEqual([99, 97, 95]);
  transaction(() => append('leaf', 101, 'more', null, 'root', 21));
  expect(list()[0]?.version).toBe(101);
  expect(list(after).map(item => item.version)).toEqual([97, 96, 95]);
  docs.trash.move(library, 'leaf', 22);
  expect(list(after)).toEqual([]);
});

test('restored proposals retain their exact history and decisions while all old suggestion keys are inactive', () => {
  const { dir, library, create, save, edit, accept, reviews, transaction, docs } = fixture();
  create();
  save(child);
  save(edit);
  accept();
  transaction(() => reviews.confirm(library, 'child', 1, 19));
  docs.tree.move(library, 'child', null);
  docs.trash.move(library, 'root', 20);
  const target = join(dir, 'copy');
  restoreStorage(backupStorage(dir), target);
  const restored = openStorage(target);
  try {
    const copy = restored.documents.reviews;
    expect(copy.get(library, 'new')).toEqual(reviews.get(library, 'new'));
    expect(copy.list(library, 'pending', null, 10)).toEqual([edit]);
    expect(copy.active(library, 'reviewer')).toBe(false);
    expect(restored.agents.grant('first-key')).toBeUndefined();
    expect(copy.changes(library, null, null, true, null, 10)).toMatchObject([
      { documentId: 'child', version: 1, confirmedAt: 19, suggested: true },
    ]);
  } finally {
    restored.close();
  }
});

test('a forged original paragraph or damaged result cannot pass isolated backup verification', () => {
  const { dir, create, save, edit, accept, db } = fixture();
  create();
  save(child);
  save(edit);
  accept();
  const backup = backupStorage(dir);
  db.exec("UPDATE review_proposals SET original='伪造' WHERE id='edit'");
  expect(() => backupStorage(dir)).toThrow(/proposal paragraph/);
  const file = join(backup, 'snapshot.sqlite');
  const broken = new Database(file);
  try {
    broken.exec("UPDATE review_proposals SET markdown='different' WHERE id='new'");
  } finally {
    broken.close();
  }
  writeFileSync(join(backup, 'sha256'), createHash('sha256').update(readFileSync(file)).digest('hex') + '\n');
  const target = join(dir, 'bad');
  expect(() => restoreStorage(backup, target)).toThrow(/proposal history/);
  expect(existsSync(join(target, 'prism.db'))).toBe(false);
});

test('explicit upgrade from schema 14 leaves all existing connections unchanged and rolls back on failure', () => {
  const { db, dir, close } = fixture();
  schemaFourteen(db);
  const legacy = agentStore(db);
  expect(legacy.create('owner', 'reader', 'root', '读者', 'read', 'read-key', 1, null)).not.toHaveProperty('suggestOnly');
  expect(() => legacy.create('owner', 'suggest', 'root', '建议', 'read', 'other', 1, null, true)).toThrow(/upgrade/);
  db.exec(`CREATE TRIGGER interrupt BEFORE INSERT ON schema_migrations WHEN NEW.version=15
    BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
  close();
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  expect(() => upgradeStorage(dir)).toThrow(/interrupted/);
  const previous = new Database(join(dir, 'prism.db'));
  try {
    expect(previous.prepare('PRAGMA user_version').get()?.user_version).toBe(14);
    expect(previous.prepare("SELECT 1 FROM sqlite_schema WHERE name='review_proposals'").get()).toBeUndefined();
    previous.exec('DROP TRIGGER interrupt');
  } finally {
    previous.close();
  }
  const folder = upgradeStorage(dir)!;
  const before = new Database(join(folder, 'snapshot.sqlite'), { readOnly: true });
  try {
    expect(before.prepare('PRAGMA user_version').get()?.user_version).toBe(14);
  } finally {
    before.close();
  }
  const active = openStorage(dir);
  try {
    expect(active.agents.grant('read-key')).toMatchObject({ id: 'reader', access: 'read' });
    expect(active.agents.list('owner').some(item => item.suggestOnly)).toBe(false);
    expect(upgradeStorage(dir)).toBeUndefined();
  } finally {
    active.close();
  }
});
