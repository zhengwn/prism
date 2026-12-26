import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { PageMetadata } from '../../packages/contracts/src/index.js';
import {
  backupStorage, openStorage, rebuildSearchIndex, restoreStorage, upgradeStorage,
} from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { schemaThirteen } from './storage-schema.js';

const digest = createHash('sha256').update('synthetic chunk').digest('hex');

function fixture() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'prism-search-'));
  const dir = temp.path;
  const storage = openStorage(dir);
  const db = new Database(join(dir, 'prism.db'));
  const close = () => {
    if (db.isOpen) db.close();
    storage.close();
  };
  onTestFinished(() => { close(); temp.remove(); });
  storage.auth.createOwner('owner', 'Tester', 'disabled');
  db.exec("INSERT INTO users(id,username,credential) VALUES('other','other','disabled')");
  const store = storage.documents;
  const library = store.library('owner')!;
  const other = store.library('other')!;
  function document(id: string, title: string, markdown = '', data: PageMetadata = {}, version = 1,
      restore?: number, owner = 'owner') {
    const key = store.library(owner)!;
    store.transaction(() => {
      store.append(key, {
        id, title, markdown, version, authorId: owner, parentId: null, createdAt: 1, updatedAt: version,
      }, randomUUID(), 'synthetic', owner, null);
      // Metadata is a separate row within the same transaction.
      store.templates.metadata(key, id, version, data);
      store.references.index(key, id, version, restore);
      if (restore !== undefined) store.recordRestore(key, id, version, restore, '恢复');
    });
  }
  function source(id: string, text: string, version = 1, owner = 'owner') {
    const key = store.library(owner)!;
    store.transaction(() => store.sources.append(key, {
      id, version, title: '研究记录', author: '作者甲', url: 'https://example.invalid/paper',
      published: '2025-04', text, hasText: true, collectorId: owner, collectedAt: version,
    }, 'source-' + id, owner, null));
  }
  return { dir, db, close, storage, library, other, store, document, source, index: store.searchIndex };
}

test('FTS matches normalized literal phrases including one or two characters, punctuation and mixed scripts', () => {
  const { document, index, library } = fixture();
  const rows = ['中文知识管理系统', '知识 管理', 'AI 编程 C++', 'AI编程 C#', 'ＡＩ 编程 Ｃ＋＋', 'A-B', 'A B',
    'Go offline tools/list', 'go.offline tools-list', 'v1.2', '100%_done', '小🍃树林', 'Café', 'cafe', '" OR *'];
  rows.forEach((title, i) => document(String(i), title));
  const ids = rows.map((_, i) => String(i));
  const normalized = (s: string) => s.normalize('NFKC').toLowerCase();
  for (const query of ['知', '知识', '知识管', 'AI', 'ai编程', 'C++', 'C#', '+', 'A-B', 'Go', 'go offline',
    'tools/list', 'v1.2', '100%', '_', '🍃', '🍃树', 'CAFÉ', 'cafe', '" OR *', 'NOT', 'body:', '*']) {
    const expected = ids.filter(id => normalized(rows[Number(id)]!).includes(normalized(query))).sort();
    expect(index.candidates(library, ids, [], [query]).map(item => item.id), query).toEqual(expected);
  }
});

test('phrases can match distinct authorized fields without exposing internal routes or crossing field boundaries', () => {
  const { document, source, index, library } = fixture();
  document('same', '测试数', '据库 [报告](#doc/hidden/revisions/9/anchors/top)', {
    tags: ['部署', '#source/paper/snapshots/2'],
    properties: [{ name: '平台', state: 'value', value: 'macOS ARM64' }, { name: '升级', state: 'unverified' },
      { name: '结论', state: 'unset' }, { name: '第三方', state: 'not_applicable' }],
  });
  source('same', '原文 #doc/hidden 和 #source/note/snapshots/12');
  const find = (...terms: string[]) => index.candidates(library, ['same', 'same'], ['same'], terms);
  const doc = { kind: 'document', id: 'same' };
  const paper = { kind: 'source', id: 'same' };
  expect(find('测试', '报告', '平台', 'macOS', '部署', '升级', 'unverified', 'unset', 'not_applicable')).toEqual([doc]);
  expect(find('研究', '作者', '04', 'invalid/paper', '原文')).toEqual([paper]);
  expect(find('报告', '原文')).toEqual([]);
  expect(find('数据库')).toEqual([]);
  expect(find('value')).toEqual([]);
  for (const marker of ['hidden', 'anchors/top', 'source/paper', 'snapshots/12', '#doc/']) {
    expect(find(marker)).toEqual([]);
  }
  expect(find('', '  ')).toEqual([doc, paper]);
  expect(find('原文', '', '原文')).toEqual([paper]);
});

test('the last code points of a maximum-size current body remain searchable', () => {
  const { source, library, index } = fixture();
  const suffix = '㍿🚀.NET';
  const text = 'x'.repeat(512 * 1024 - Buffer.byteLength(suffix)) + suffix;
  source('long', text);
  expect(index.candidates(library, [], ['long'], ['株式会社🚀.net'])).toEqual([{ kind: 'source', id: 'long' }]);
});

test('a visible ID projection excludes other libraries, revoked sources and trashed documents before matching', () => {
  const { store, storage, index, library, other, document, source } = fixture();
  document('atlas', '公开');
  document('secret', '不可见');
  document('atlas', '另一库', '', {}, 1, undefined, 'other');
  source('report', '公开');
  source('another', '不可见');
  source('report', '另一库', 1, 'other');
  storage.agents.create('owner', 'reader', 'atlas', 'B', 'read', 'synthetic-key', 1, null);
  expect(index.sourceIds(library, null)).toEqual(['another', 'report']);
  expect(index.sourceIds(library, 'reader')).toEqual([]);
  store.sources.grant(library, 'report', 'reader', 'read');
  expect(index.sourceIds(library, 'reader')).toEqual(['report']);
  expect(index.sourceIds(other, 'reader')).toEqual([]);
  const find = (terms: string[]) => index.candidates(library, ['atlas'], index.sourceIds(library, 'reader'), terms);
  expect(find(['不可见'])).toEqual([]);
  expect(find(['另一库'])).toEqual([]);
  const hits = find(['公开']);
  expect(hits).toEqual([{ kind: 'document', id: 'atlas' }, { kind: 'source', id: 'report' }]);
  for (let i = 0; i < 25; i++) document('hidden-' + i, '公开'.repeat(50));
  expect(find(['公开'])).toEqual(hits);
  store.trash.move(library, 'atlas', 1);
  expect(find(['公开'])).toEqual([hits[1]]);
  expect(find([])).toEqual([hits[1]]);
  store.trash.restore(library, 'atlas');
  expect(find(['公开'])).toEqual(hits);
  storage.agents.replace('owner', 'reader', null, 10);
  expect(index.sourceIds(library, 'reader')).toEqual([]);
  expect(find(['公开'])).toEqual([hits[0]]);
  expect(index.candidates(library, [], [], [])).toEqual([]);
});

test('head changes, clears and restores replace matches atomically, preserving older revision contents', () => {
  const { document, source, store, library, index, db } = fixture();
  document('atlas', '旧标题', '首版', { tags: ['首发'] });
  source('report', '旧原文');
  const find = (term: string) => index.candidates(library, ['atlas'], ['report'], [term]);
  db.exec("CREATE TRIGGER stop_index BEFORE UPDATE ON search_rows BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  expect(() => document('atlas', '新标题', '第二版', {}, 2)).toThrow(/interrupted/);
  expect(() => source('report', '新原文', 2)).toThrow(/interrupted/);
  expect(store.read(library, 'atlas')?.version).toBe(1);
  expect(store.sources.get(library, 'report')?.version).toBe(1);
  expect(find('旧')).toHaveLength(2);
  db.exec('DROP TRIGGER stop_index');
  document('atlas', '新标题', '第二版', {}, 2);
  source('report', '新原文', 2);
  expect(find('首发')).toEqual([]);
  expect(find('旧')).toEqual([]);
  expect(find('新')).toHaveLength(2);
  document('atlas', '旧标题', '首版', { tags: ['首发'] }, 3, 1);
  expect(find('第二版')).toEqual([]);
  expect(find('首发')).toEqual([{ kind: 'document', id: 'atlas' }]);
  expect(store.read(library, 'atlas', 2)?.markdown).toBe('第二版');
});

test('vector cache is immutable per library, model and digest, with no source text column', () => {
  const { db, index, library, other } = fixture();
  const vector = [0.25, -1.5, 2];
  index.remember(library, 'local', digest, vector);
  index.remember(library, 'local', digest, [0]);
  expect(index.vector(library, 'local', digest)).toEqual(vector);
  expect(index.vector(other, 'local', digest)).toBeUndefined();
  expect(index.vector(library, 'changed', digest)).toBeUndefined();
  expect(index.vector(library, 'local', '0'.repeat(64))).toBeUndefined();
  index.remember(other, 'local', digest, [1]);
  index.remember(library, 'other', digest, Array(4096).fill(1));
  expect(index.vector(other, 'local', digest)).toEqual([1]);
  expect(index.vector(library, 'other', digest)).toHaveLength(4096);
  for (const v of [[], [Infinity], [NaN], Array(4097).fill(1)]) {
    expect(() => index.remember(library, 'bad', digest, v)).toThrow(/Invalid embedding/);
  }
  expect(() => index.remember(library, 'local', 'not-a-digest', [1])).toThrow();
  expect(db.prepare('PRAGMA table_info(embedding_cache)').all().map(row => row.name))
    .toEqual(['library_id', 'model', 'digest', 'vector']);
});

test('schema 11 requires a verified pre-upgrade backup and transactionally backfills the current heads', () => {
  const { dir, db, document, source, store, library, close } = fixture();
  document('atlas', '历史标题', '首版');
  document('atlas', '当前标题', '正文', { tags: ['发布'] }, 2);
  document('trashed', '回收');
  store.trash.move(library, 'trashed', 1);
  source('paper', '论文');
  schemaThirteen(db);
  db.exec(`DROP TABLE skill_suggestions; DROP TABLE skill_grants; DROP TABLE skill_versions;
    DROP TABLE search_fts; DROP TABLE search_rows; DROP TABLE embedding_cache;
    DELETE FROM schema_migrations WHERE version>=12; PRAGMA user_version=11;
    CREATE TRIGGER stop_migration BEFORE INSERT ON schema_migrations WHEN NEW.version=12 BEGIN
      SELECT RAISE(ABORT, 'interrupted');
    END;`);
  close();
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  expect(() => rebuildSearchIndex(dir)).toThrow(/Upgrade/);
  expect(() => upgradeStorage(dir)).toThrow(/interrupted/);
  const old = new Database(join(dir, 'prism.db'));
  try {
    expect(old.prepare('PRAGMA user_version').get()?.user_version).toBe(11);
    expect(old.prepare("SELECT name FROM sqlite_schema WHERE name='search_rows'").get()).toBeUndefined();
    old.exec('DROP TRIGGER stop_migration');
  } finally {
    old.close();
  }
  const saved = new Database(join(upgradeStorage(dir)!, 'snapshot.sqlite'), { readOnly: true });
  try {
    expect(saved.prepare('PRAGMA user_version').get()?.user_version).toBe(11);
  } finally {
    saved.close();
  }
  const active = openStorage(dir);
  try {
    const candidates = (term: string) => active.documents.searchIndex.candidates(library, ['atlas', 'trashed'], ['paper'], [term]);
    expect(candidates('历史标题')).toEqual([]);
    expect(candidates('发布')).toEqual([{ kind: 'document', id: 'atlas' }]);
    expect(candidates('论文')).toEqual([{ kind: 'source', id: 'paper' }]);
    expect(candidates('回收')).toEqual([]);
    active.documents.trash.restore(library, 'trashed');
    expect(candidates('回收')).toHaveLength(1);
  } finally {
    active.close();
  }
});

test('snapshot validation detects drift in both the projection and postings, and offline repair preserves primary data', () => {
  const { dir, db, document, source, library, index, close } = fixture();
  document('atlas', '会话', '真实正文');
  source('paper', '原始依据');
  index.remember(library, 'local', digest, [1]);
  const snapshot = backupStorage(dir);
  const target = join(dir, 'restored');
  restoreStorage(snapshot, target);
  const copy = openStorage(target);
  try {
    expect(copy.documents.searchIndex.candidates(library, ['atlas'], ['paper'], ['依据'])).toHaveLength(1);
  } finally {
    copy.close();
  }
  db.exec("UPDATE search_rows SET body='x61' WHERE kind='document'");
  expect(() => backupStorage(dir)).toThrow(/Search index/);
  close();
  rebuildSearchIndex(dir);
  const repaired = openStorage(dir);
  try {
    expect(repaired.documents.read(library, 'atlas')?.markdown).toBe('真实正文');
    expect(repaired.documents.searchIndex.vector(library, 'local', digest)).toBeUndefined();
    expect(repaired.documents.searchIndex.candidates(library, ['atlas'], ['paper'], ['正文'])).toHaveLength(1);
  } finally {
    repaired.close();
  }
  const file = join(snapshot, 'snapshot.sqlite');
  const damaged = new Database(file);
  try {
    damaged.exec(`INSERT INTO search_fts(search_fts,rowid,body,fields)
      SELECT 'delete',seq,body,fields FROM search_rows WHERE kind='source'`);
  } finally {
    damaged.close();
  }
  writeFileSync(join(snapshot, 'sha256'), createHash('sha256').update(readFileSync(file)).digest('hex') + '\n');
  const bad = join(dir, 'damaged');
  expect(() => restoreStorage(snapshot, bad)).toThrow();
  expect(existsSync(join(bad, 'prism.db'))).toBe(false);
});
