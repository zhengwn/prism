import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { Documents } from '../../packages/core/src/index.js';
import { createAgentTables } from '../../packages/database/src/agents.js';
import { createAuthTables } from '../../packages/database/src/auth.js';
import { createDocumentTables, createRevisionRestores } from '../../packages/database/src/documents.js';
import { backupStorage, openStorage, restoreStorage, upgradeStorage } from '../../packages/database/src/index.js';
import { createOAuthTables } from '../../packages/database/src/oauth.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { createTreeTables } from '../../packages/database/src/tree.js';

function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'prism-links-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const original = {
  requestId: 'first', baseVersion: 0, title: '复盘', markdown: '# 验证范围\r\n\r\n🌱 [记录](#doc/missing)  \r\n', parentId: null,
};
const fingerprint = createHash('sha256').update(JSON.stringify([null, original])).digest('hex');

function schemaEight(dir: string) {
  const db = new Database(join(dir, 'prism.db'));
  try {
    db.exec(`PRAGMA application_id = 0x5052534d;
      PRAGMA user_version = 8;
      CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
      INSERT INTO schema_migrations(version) VALUES(1),(2),(3),(4),(5),(6),(7),(8);`);
    createAuthTables(db);
    createDocumentTables(db);
    createAgentTables(db);
    db.exec(`ALTER TABLE agent_connections ADD COLUMN oauth_client_id TEXT
      CHECK (oauth_client_id IS NULL OR length(oauth_client_id) > 0)`);
    createOAuthTables(db);
    createRevisionRestores(db);
    createTreeTables(db);
    db.exec(`BEGIN;
      INSERT INTO users VALUES('owner','original','placeholder',1);
      INSERT INTO documents(library_id,id,access,created_at,current_version)
        SELECT id,'report','private',1,4 FROM libraries;`);
    const add = db.prepare("INSERT INTO revisions SELECT id,'report',?,'复盘',?,'owner',?,?,?,NULL FROM libraries");
    add.run(1, original.markdown, 1, original.requestId, fingerprint);
    add.run(2, '新增段落\n\n' + original.markdown, 2, 'prepend', 'unused');
    add.run(3, '', 3, 'clear', 'unused');
    add.run(4, original.markdown, 4, 'restore', 'unused');
    db.exec("INSERT INTO revision_restores SELECT id,'report',4,1,'恢复' FROM libraries; COMMIT");
  } finally {
    db.close();
  }
}

test('schema 8 backfill preserves positions, IDs through edits and restores, and original request fingerprints', () => {
  const dir = directory();
  schemaEight(dir);
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  const backup = new Database(join(upgradeStorage(dir)!, 'snapshot.sqlite'), { readOnly: true });
  try {
    expect(backup.prepare('PRAGMA user_version').get()?.user_version).toBe(8);
    expect(backup.prepare("SELECT 1 FROM sqlite_schema WHERE name='revision_anchors'").get()).toBeUndefined();
  } finally {
    backup.close();
  }
  const storage = openStorage(dir);
  try {
    const store = storage.documents;
    const library = store.library('owner')!;
    const refs = store.references;
    const anchors = refs.anchors(library, 'report', 1);
    expect(anchors.map(anchor => anchor.kind)).toEqual(['section', 'paragraph']);
    expect(anchors[0]).toMatchObject({ label: '验证范围', start: 0, end: original.markdown.length });
    expect(refs.anchors(library, 'report', 2).slice(1).map(a => a.id)).toEqual(anchors.map(a => a.id));
    expect(refs.anchors(library, 'report', 3)).toEqual([]);
    expect(refs.anchors(library, 'report', 4)).toEqual(anchors);
    const links = refs.links(library, 'report', 1);
    expect(links.map(link => original.markdown.slice(link.start, link.end))).toEqual(['[记录](#doc/missing)']);
    expect(refs.links(library, 'report', 4)).toEqual(links);
    expect(refs.target(library, 'missing')).toBeUndefined();
    expect(new Documents(store).write('owner', null, original)).toMatchObject({ id: 'report', version: 1 });
    expect(store.read(library, 'report')?.version).toBe(4);
    const target = join(dir, 'recovered');
    restoreStorage(backupStorage(dir), target);
    const restored = openStorage(target);
    try {
      expect(restored.documents.references.anchors(library, 'report', 4)).toEqual(anchors);
      expect(restored.documents.references.links(library, 'report', 4)).toEqual(links);
    } finally {
      restored.close();
    }
  } finally {
    storage.close();
  }
});

test('a failed backfill leaves schema 8 and its original content untouched', () => {
  const dir = directory();
  schemaEight(dir);
  const db = new Database(join(dir, 'prism.db'));
  try {
    db.exec(`CREATE TRIGGER stop_upgrade BEFORE INSERT ON schema_migrations WHEN NEW.version=9
      BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    expect(() => upgradeStorage(dir)).toThrow(/interrupted/);
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(8);
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('revision_anchors','revision_links')").get()).toBeUndefined();
    expect(db.prepare('SELECT markdown FROM revisions WHERE version=4').get()?.markdown).toBe(original.markdown);
    db.exec('DROP TRIGGER stop_upgrade');
    expect(upgradeStorage(dir)).toBeTruthy();
  } finally {
    db.close();
  }
});

function fixture() {
  const dir = directory();
  const storage = openStorage(dir);
  const db = new Database(join(dir, 'prism.db'));
  onTestFinished(() => {
    db.close();
    storage.close();
  });
  storage.auth.createOwner('owner', 'Tester', 'disabled');
  db.exec("INSERT INTO users(id, username, credential) VALUES('other', 'Other', 'disabled')");
  const store = storage.documents;
  const library = store.library('owner')!;
  const other = store.library('other')!;
  function save(id: string, version: number, markdown: string, owner = 'owner', request: string = randomUUID()) {
    const key = store.library(owner)!;
    store.transaction(() => {
      store.append(key, {
        id, parentId: null, title: owner + '-' + id + version, markdown, authorId: owner,
        createdAt: 1, updatedAt: version, version,
      }, request, 'synthetic', owner, null);
      store.references.index(key, id, version);
    });
  }
  return { dir, db, store, refs: store.references, library, other, save };
}

test('backlinks use allowed current sources, deduplicate by destination and never join another library', () => {
  const { refs, library, other, save } = fixture();
  save('target', 1, '# 章节');
  const anchor = refs.anchors(library, 'target', 1)[0]!;
  const links = [
    '[一](#doc/target/revisions/1/anchors/' + anchor.id + ')',
    '[二](#doc/target)', '[三](#doc/target/revisions/1)', '[重复](#doc/target)',
    '[四](#doc/target/anchors/missing)', '[五](#doc/private)',
  ];
  const markdown = links.join(' ');
  save('source', 1, markdown);
  save('second', 1, '[当前](#doc/target)');
  save('private', 1, '保密', 'other');
  save('target', 1, '同名', 'other');
  save('source', 1, '[另一份](#doc/target)', 'other');
  save('target', 2, '新正文');
  expect(refs.target(library, 'target', 1, anchor.id)).toEqual({
    title: 'owner-target1', revision: 1, anchorLabel: '章节',
  });
  expect(refs.target(library, 'target', undefined, anchor.id)).toEqual({ title: 'owner-target2', revision: 2 });
  expect(refs.target(library, 'target', 3)).toBeUndefined();
  expect(refs.target(library, 'private')).toBeUndefined();
  expect(refs.backlinks(library, 'private', null)).toEqual([]);
  expect(refs.links(library, 'source', 1).map(l => markdown.slice(l.start, l.end))).toEqual(links);
  const first = { documentId: 'source', title: 'owner-source1', revision: 1 };
  const second = { documentId: 'second', title: 'owner-second1', revision: 1 };
  expect(refs.backlinks(library, 'target', null)).toEqual([
    { ...first, version: 1, anchorId: anchor.id }, first, { ...first, version: 1 }, { ...first, anchorId: 'missing' }, second,
  ]);
  expect(refs.backlinks(library, 'target', ['second'])).toEqual([second]);
  expect(refs.backlinks(library, 'target', [])).toEqual([]);
  expect(refs.backlinks(other, 'target', null)).toEqual([{ ...first, title: 'other-source1' }]);
  save('source', 2, '取消关联');
  expect(refs.backlinks(library, 'target', null)).toEqual([second]);
  expect(refs.links(library, 'source', 1)).toHaveLength(links.length);
});

test('absolute links are scoped to the trusted origin and preserve the old revision index across backup and restore', () => {
  const { dir, store, refs, library, other, save } = fixture();
  const origin = 'https://prism.example.invalid';
  const href = origin + '/#doc/target/revisions/1';
  save('target', 1, 'Original');
  save('target', 2, 'Latest');
  save('report', 1, href + '\n\n<' + href + '>\n\n[explicit](' + href + ')');
  save('other', 1, '[external](https://other.invalid/#doc/target/revisions/1)\n\n`' + href + '`');
  save('report', 1, href, 'other');
  expect(refs.links(library, 'report', 1)).toEqual([]);
  expect(refs.links(library, 'report', 1, origin)).toHaveLength(3);
  const expected = [{ documentId: 'report', revision: 1, title: 'owner-report1', version: 1 }];
  expect(refs.backlinks(library, 'target', ['report'], origin)).toEqual(expected);
  expect(refs.backlinks(library, 'target', ['other'], origin)).toEqual([]);
  expect(refs.backlinks(library, 'target', null, origin + ':8888')).toEqual([]);
  expect(refs.backlinks(other, 'target', null, origin)).toEqual([]);
  const recovered = join(dir, 'restored-origin');
  restoreStorage(backupStorage(dir), recovered);
  const copy = openStorage(recovered);
  try {
    expect(copy.documents.references.backlinks(library, 'target', null, origin)).toEqual(expected);
    expect(copy.documents.references.links(library, 'report', 1)).toEqual([]);
    expect(copy.documents.read(library, 'report')).toEqual(store.read(library, 'report'));
  } finally { copy.close(); }
  save('report', 2, 'Removed');
  expect(refs.backlinks(library, 'target', null, origin)).toEqual([]);
});

test('an interrupted link insertion rolls back the revision, replay key and already inserted anchors', () => {
  const { db, library, store, refs, save } = fixture();
  save('source', 1, '# 初版');
  db.exec("CREATE TRIGGER stop_links BEFORE INSERT ON revision_links BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
  const attempt = () => save('source', 2, '## 第二版\n\n[原文](#doc/target)', 'owner', 'retry');
  expect(attempt).toThrow(/interrupted/);
  expect(store.read(library, 'source')?.version).toBe(1);
  expect(store.replay(library, 'retry')).toBeUndefined();
  expect(refs.anchors(library, 'source', 2)).toEqual([]);
  db.exec('DROP TRIGGER stop_links');
  attempt();
  expect(refs.links(library, 'source', 2)).toHaveLength(1);
  expect(() => db.exec("UPDATE revision_anchors SET anchor_id='duplicate' WHERE version=2")).toThrow(/UNIQUE/);
});

test.each(["UPDATE revision_anchors SET anchor_id='wrong'", 'DELETE FROM revision_links'])(
  'snapshot checks reject inconsistent historical references with %s', damage => {
    const { dir, db, save } = fixture();
    save('source', 1, '[原文](#doc/target)');
    save('source', 2, '无链接的当前版');
    db.exec(damage + ' WHERE version=1');
    expect(() => backupStorage(dir)).toThrow(/reference index/);
    const snapshot = directory();
    const file = join(snapshot, 'snapshot.sqlite');
    db.prepare('VACUUM INTO ?').run(file);
    writeFileSync(join(snapshot, 'sha256'), createHash('sha256').update(readFileSync(file)).digest('hex') + '\n');
    const destination = join(dir, 'incomplete');
    expect(() => restoreStorage(snapshot, destination)).toThrow(/reference index/);
    expect(existsSync(join(destination, 'prism.db'))).toBe(false);
  },
);
