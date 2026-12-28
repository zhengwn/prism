import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { Citation, SourceSnapshot } from '../../packages/contracts/src/index.js';
import { Agents, Documents } from '../../packages/core/src/index.js';
import { createAgentTables } from '../../packages/database/src/agents.js';
import { createAuthTables } from '../../packages/database/src/auth.js';
import { createDocumentTables, createRevisionRestores } from '../../packages/database/src/documents.js';
import { backupStorage, openStorage, restoreStorage, upgradeStorage } from '../../packages/database/src/index.js';
import { createOAuthTables } from '../../packages/database/src/oauth.js';
import { createReferenceTables } from '../../packages/database/src/references.js';
import { verifySources } from '../../packages/database/src/sources.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { createTemplateTables } from '../../packages/database/src/templates.js';
import { createTreeTables } from '../../packages/database/src/tree.js';

function directory() {
  const path = mkdtempSync(join(tmpdir(), 'prism-source-'));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function snapshot(id: string, version = 1, text = '原始资料'): SourceSnapshot {
  return {
    id, version, title: 'Paper ' + id, url: 'https://example.invalid/' + id + '/' + version,
    author: '研究者', published: '2026', text, hasText: Boolean(text), collectedAt: version, collectorId: 'owner',
  };
}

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
  const sources = store.sources;
  const agents = new Agents(storage.agents);
  function document(id: string, owner = 'owner', version = 1, citations: Citation[] = [], sourceVersion?: number) {
    const key = store.library(owner)!;
    store.transaction(() => {
      store.append(key, {
        id, title: id, parentId: null, markdown: '文档', authorId: owner, version, createdAt: 1, updatedAt: version,
      }, randomUUID(), 'synthetic', owner, null);
      store.references.index(key, id, version, sourceVersion);
      sources.cite(key, id, version, citations);
      if (sourceVersion !== undefined) store.recordRestore(key, id, version, sourceVersion, '恢复');
    });
  }
  document('A');
  document('B');
  document('foreign', 'other');
  const connection = agents.create('owner', { rootId: 'A', name: 'Editor', access: 'write' }).connection;
  const otherAgent = agents.create('other', { rootId: 'foreign', name: 'Other', access: 'write' }).connection;
  function add(page: SourceSnapshot, identity = page.url) {
    store.transaction(() => sources.append(library, page, identity, 'owner', null));
  }
  return { dir, db, sources, store, agents, library, other, connection, otherAgent, add, document };
}

test('schema 10 is backed up before adding sources, and failed migration preserves document versions and metadata', () => {
  const dir = directory();
  const db = new Database(join(dir, 'prism.db'));
  try {
    db.exec(`PRAGMA application_id=0x5052534d;
      PRAGMA user_version=10;
      CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
      INSERT INTO schema_migrations(version) VALUES(1),(2),(3),(4),(5),(6),(7),(8),(9),(10);`);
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
        SELECT id,'report','private',1,1 FROM libraries;
      INSERT INTO revisions SELECT id,'report',1,'旧版','## 记录','owner',1,'old','unchanged',NULL FROM libraries;
      COMMIT;`);
    createReferenceTables(db);
    createTemplateTables(db);
    db.exec(`INSERT INTO revision_metadata SELECT id,'report',1,'["复盘"]','[]',NULL,NULL FROM libraries;
      CREATE TRIGGER stop_upgrade BEFORE INSERT ON schema_migrations WHEN NEW.version=11
        BEGIN SELECT RAISE(ABORT, 'interrupted'); END`);
    expect(() => openStorage(dir)).toThrow(/db:upgrade/);
    expect(() => upgradeStorage(dir)).toThrow(/interrupted/);
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(10);
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sources'").get()).toBeUndefined();
    expect(db.prepare("SELECT 1 FROM pragma_table_info('libraries') WHERE name='source_version'").get()).toBeUndefined();
    db.exec('DROP TRIGGER stop_upgrade');
  } finally {
    db.close();
  }
  const backup = new Database(join(upgradeStorage(dir)!, 'snapshot.sqlite'), { readOnly: true });
  try {
    expect(backup.prepare('PRAGMA user_version').get()?.user_version).toBe(10);
    expect(backup.prepare("SELECT 1 FROM sqlite_schema WHERE name='source_snapshots'").get()).toBeUndefined();
  } finally {
    backup.close();
  }
  const storage = openStorage(dir);
  try {
    const store = storage.documents;
    const library = store.library('owner')!;
    expect(store.read(library, 'report')).toMatchObject({ title: '旧版', version: 1, markdown: '## 记录', tags: ['复盘'] });
    expect(store.replay(library, 'old')?.fingerprint).toBe('unchanged');
    expect(store.references.anchors(library, 'report', 1)[0]?.label).toBe('记录');
    expect(store.sources.version(library)).toBe(1);
    expect(store.sources.list(library, null, '', null, 10)).toEqual([]);
    expect(store.sources.citations(library, 'report', 1)).toEqual([]);
  } finally {
    storage.close();
  }
});

test('visibility precedes deduplication, search and paging, including historical identities and duplicate URLs', () => {
  const { sources, store, add, library, connection, other } = fixture();
  const agent = connection.id;
  const first = snapshot('a');
  const second = { ...snapshot('b', 1, '设备 A'), url: first.url };
  const third = snapshot('c', 1, '');
  const tree = store.tree.snapshot(library);
  add(first);
  expect(sources.duplicate(library, agent, first.url)).toBeUndefined();
  add(second);
  add(third);
  sources.grant(library, second.id, agent, 'read');
  sources.grant(library, third.id, agent, 'create');
  expect(sources.duplicate(library, null, first.url)).toBe(first.id);
  expect(sources.duplicate(library, agent, first.url)).toBe(second.id);
  expect(sources.duplicate(other, null, first.url)).toBeUndefined();
  expect(sources.list(library, agent, '原始资料', null, 10)).toEqual([]);
  const batch = sources.list(library, agent, '', null, 1);
  expect(batch).toMatchObject([{ id: second.id, hasText: true }]);
  expect(batch[0]).not.toHaveProperty('text');
  expect(sources.list(library, agent, '', second.id, 1)).toMatchObject([{ id: third.id, hasText: false }]);
  const next = snapshot(second.id, 2, '更正：仅首次启动');
  add(next);
  expect(sources.list(library, agent, '设备 A', null, 10)).toEqual([]);
  for (const query of ['首次', 'paper b', next.url, next.published, next.author]) {
    expect(sources.list(library, agent, query, null, 10)[0]?.id).toBe(second.id);
  }
  expect(sources.duplicate(library, agent, first.url)).toBe(second.id);
  expect(sources.get(library, second.id, 1)).toEqual(second);
  expect(sources.get(library, second.id)).toEqual(next);
  expect(store.tree.snapshot(library)).toEqual(tree);
});

test('file-only collection compares all bindings of visible snapshots, including legacy partial digests', () => {
  const { store, db, library, sources, connection, other } = fixture();
  const docs = new Documents(store);
  const digest = (hashes: string[]) => createHash('sha256').update(JSON.stringify(['files', hashes.sort()])).digest('hex');
  function upload(name: string, value: string) {
    const id = randomUUID();
    const bytes = Buffer.from(value);
    docs.attachments.upload('owner', { id, name, size: bytes.length, offset: 0 }, bytes);
    return id;
  }
  const a = upload('one.pdf', 'A');
  const b = upload('two.pdf', 'B');
  const copy = upload('copy.pdf', 'B');
  const collect = (uploadIds: string[], id: string | null = null, baseVersion = 0) =>
    docs.sources.write('owner', id, { requestId: randomUUID(), title: '资料', baseVersion, uploadIds });
  const { id } = collect([a]);
  const [hashA, hashB] = docs.attachments.prepared('owner', [a, b]).map(file => file.sha256);
  const hashes = [hashA!, hashB!].sort();
  const legacy = digest([hashB!]);
  // Simulate an older writer that carried A into v2 but recorded only B in the identity.
  store.transaction(() => {
    sources.append(library, { ...snapshot(id, 2, ' \t\u3000'), url: '' }, legacy, 'owner', null);
    docs.attachments.bind('owner', library, 'source', id, 2, 1, [b]);
  });
  expect(docs.sources.read('owner', id).attachments.map(item => item.name)).toEqual(['one.pdf', 'two.pdf']);
  expect(collect([copy, a])).toEqual({ id, version: 2, duplicate: true });
  expect(collect([b]).duplicate).toBe(false);
  expect(sources.duplicate(library, connection.id, hashes)).toBeUndefined();
  expect(sources.duplicate(other, null, hashes)).toBeUndefined();
  sources.grant(library, id, connection.id, 'read');
  expect(sources.duplicate(library, connection.id, hashes)).toBe(id);
  const current = collect([copy], id, 2);
  expect(current).toEqual({ id, version: 3, duplicate: false });
  for (const files of [[a], [a, b], [b, copy, a]]) {
    expect(collect(files)).toEqual({ ...current, duplicate: true });
  }
  expect(collect([b, copy]).duplicate).toBe(false);
  const identities = db.prepare('SELECT identity FROM source_snapshots WHERE source_id=? ORDER BY version');
  expect(identities.all(id).map(row => row.identity)).toEqual([digest([hashA!]), legacy, digest([...hashes, hashB!])]);
});

test('text and URL identities do not absorb independent file-only sources', () => {
  const { store } = fixture();
  const docs = new Documents(store);
  const uploadIds = ['file'];
  docs.attachments.upload('owner', { id: 'file', name: 'data', size: 1, offset: 0 }, Buffer.from('x'));
  const collect = (text: string, url: string) => docs.sources.write('owner', null, {
    requestId: randomUUID(), title: '资料', text, url, uploadIds, baseVersion: 0,
  });
  expect(collect('原文', '').duplicate).toBe(false);
  expect(collect('', 'https://example.invalid/file').duplicate).toBe(false);
  const file = collect('', '');
  expect(file.duplicate).toBe(false);
  expect(collect('', '')).toEqual({ ...file, duplicate: true });
});

test('legacy association receipts still recheck permissions and return current versions without reapplying', () => {
  const { store, library, agents, sources, add } = fixture();
  const docs = new Documents(store);
  const { apiKey, connection } = agents.create('owner', { rootId: 'A', name: 'Writer', access: 'write' });
  const actor = agents.authenticate(apiKey);
  const source = snapshot('paper');
  add(source);
  sources.grant(library, source.id, connection.id, 'read');
  const { baseVersion, sourceVersion } = docs.sources.linked(actor, 'A');
  const body = { requestId: randomUUID(), sourceId: source.id, linked: true, baseVersion, sourceVersion };
  const fingerprint = createHash('sha256').update(JSON.stringify([
    'link-source', 'A', source.id, true, baseVersion, sourceVersion,
  ])).digest('hex');
  store.tree.record(library, 'agent:' + connection.id + ':' + body.requestId, fingerprint,
    JSON.stringify({ id: source.id, version: 1, duplicate: false }));
  docs.write('owner', 'A', { requestId: randomUUID(), baseVersion, title: '新版' });
  const replay = () => docs.sources.associate(actor, 'A', body, 'receipt');
  expect(replay()).toEqual({ baseVersion: baseVersion + 1, sourceVersion });
  expect(docs.sources.linked(actor, 'A').items).toEqual([]);
  sources.grant(library, source.id, connection.id, 'none');
  expect(replay).toThrow('missing');
});

test('source search masks internal routes before matching and never projects an unreadable source', () => {
  const { sources, add, library, connection } = fixture();
  const route = '#doc/hidden';
  add(snapshot('a', 1, 'unreadable'));
  const page = { ...snapshot('b', 1, '书签 ' + route), title: '报告 ' + route, author: route };
  add(page);
  sources.grant(library, page.id, connection.id, 'read');
  function mask(text: string) {
    expect(text).not.toContain('unreadable');
    return text.replaceAll(route, '#unavailable');
  }
  const search = (query: string) => sources.list(library, connection.id, query, null, 1, mask);
  expect(search('hidden')).toEqual([]);
  expect(search('书签')).toMatchObject([{ id: 'b', title: '报告 #unavailable', author: '#unavailable' }]);
  expect(sources.get(library, page.id)).toEqual(page);
});

test('document associations can change independently of source permissions and permission versions', () => {
  const { sources, store, library, connection, agents, add } = fixture();
  const id = 'paper';
  const agent = connection.id;
  const version = () => sources.version(library);
  expect(version()).toBe(1);
  add(snapshot(id));
  expect(version()).toBe(2);
  sources.associate(library, id, 'A', true);
  sources.associate(library, id, 'B', true);
  sources.associate(library, id, 'B', true);
  expect(version()).toBe(4);
  expect(sources.documentIds(library, id)).toEqual(['A', 'B']);
  expect(sources.sourceIds(library, 'A')).toEqual([id]);
  expect(sources.access(library, id, agent)).toBe('none');
  sources.grant(library, id, agent, 'read');
  sources.grant(library, id, agent, 'read');
  expect(version()).toBe(5);
  store.tree.setPermission(library, 'A', agent, 'none');
  store.tree.move(library, 'B', 'A');
  expect(sources.grants(library, id)).toEqual([{ agentId: agent, access: 'read' }]);
  expect(version()).toBe(5);
  sources.associate(library, id, 'A', false);
  sources.associate(library, id, 'B', false);
  expect(sources.documentIds(library, id)).toEqual([]);
  expect(sources.access(library, id, agent)).toBe('read');
  sources.grant(library, id, agent, 'write');
  expect(version()).toBe(8);
  sources.grant(library, id, agent, 'none');
  expect(sources.grants(library, id)).toEqual([]);
  sources.grant(library, id, agent, 'write');
  agents.revoke('owner', agent);
  expect(version()).toBe(11);
  expect(sources.access(library, id, agent)).toBe('none');
  expect(sources.grants(library, id)).toEqual([]);
  expect(sources.list(library, agent, '', null, 10)).toEqual([]);
  expect(() => sources.grant(library, id, agent, 'write')).toThrow(/inactive/);
});

test('source ranges and both association directions stay scoped across sparse grants and trash', () => {
  const { sources, store, library, other, connection, db } = fixture();
  const ids = Array.from({ length: 205 }, (_, i) => 'item-' + String(i).padStart(3, '0'));
  const visible = ids.filter((_, i) => i % 3 === 0);
  store.transaction(() => {
    for (const id of ids) sources.append(library, snapshot(id), id, 'owner', null);
    for (const id of visible) sources.grant(library, id, connection.id, 'read');
    sources.append(other, snapshot(ids[0]!), 'other', 'other', null);
    sources.associate(other, ids[0]!, 'foreign', true);
    for (const document of ['B', 'A']) sources.associate(library, ids[0]!, document, true);
  });
  for (const [actor, expected] of [[null, ids], [connection.id, visible]] as const) {
    const found: string[] = [];
    for (;;) {
      const page = sources.list(library, actor, '', found.at(-1) ?? null, 17);
      found.push(...page.map(item => item.id));
      if (page.length < 17) break;
    }
    expect(found).toEqual(expected);
  }
  db.prepare("INSERT INTO trash_batches(library_id,root_id,deleted_at) VALUES(?,'A',1)").run(library);
  expect(sources.documentIds(library, ids[0]!)).toEqual(['B']);
  expect(sources.documentIds(other, ids[0]!)).toEqual(['foreign']);
  expect(sources.sourceIds(library, 'A')).toEqual([]);
  expect([...store.delivery.documentHeads(library)]).toMatchObject([{ id: 'B', sourceIds: [ids[0]] }]);
  expect([...store.delivery.sourceHeads(other)]).toMatchObject([{ id: ids[0] }]);
  db.prepare("DELETE FROM trash_batches WHERE library_id=? AND root_id='A'").run(library);
  expect(sources.documentIds(library, ids[0]!)).toEqual(['A', 'B']);
  expect(sources.sourceIds(library, 'A')).toEqual([ids[0]]);
});

test('snapshot sequencing, collectors and relation keys enforce library boundaries and atomic failure', () => {
  const { db, sources, store, library, other, otherAgent, add, document } = fixture();
  const page = snapshot('paper');
  add(page);
  const before = sources.version(library);
  expect(() => add(snapshot(page.id, 3))).toThrow(/version/);
  expect(() => store.transaction(() => sources.append(library, snapshot(page.id, 2), 'x', 'other', null))).toThrow(/FOREIGN KEY/);
  expect(() => store.transaction(() => sources.append(library, snapshot(page.id, 2), 'x', 'owner', otherAgent.id))).toThrow(/inactive/);
  expect(() => sources.grant(library, page.id, otherAgent.id, 'read')).toThrow(/inactive/);
  expect(() => sources.associate(library, page.id, 'foreign', true)).toThrow(/FOREIGN KEY/);
  expect(() => sources.associate(other, page.id, 'foreign', true)).toThrow(/FOREIGN KEY/);
  expect(() => db.exec("UPDATE source_snapshots SET text='changed'")).toThrow(/immutable/);
  expect(() => db.exec('DELETE FROM source_snapshots')).toThrow(/immutable/);
  expect(sources.version(library)).toBe(before);
  expect(sources.get(library, page.id)).toEqual(page);
  expect(sources.get(other, page.id)).toBeUndefined();
  expect(() => document('foreign', 'other', 2, [{ sourceId: page.id, snapshot: 1, locator: 'p. 12' }])).toThrow(/FOREIGN KEY/);
  expect(store.read(other, 'foreign')?.version).toBe(1);
  expect(() => document('A', 'owner', 2, [
    { sourceId: page.id, snapshot: 1, locator: 'p. 12' }, { sourceId: page.id, snapshot: 2, locator: 'p. 13' },
  ])).toThrow(/FOREIGN KEY/);
  expect(sources.citations(library, 'A', 2)).toEqual([]);
  expect(store.read(library, 'A')?.version).toBe(1);
});

test('citation snapshots and collector attribution survive detaching and restoring without reviving grants', () => {
  const { dir, sources, store, library, document, connection, add } = fixture();
  const first = snapshot('article', 1, '检查原文。');
  store.transaction(() => {
    sources.append(library, first, first.url, 'owner', connection.id);
    sources.grant(library, first.id, connection.id, 'write');
    sources.associate(library, first.id, 'A', true);
  });
  const citations = [
    { sourceId: first.id, snapshot: 1, locator: '第 12 页', quote: '检查原文。' },
    { sourceId: first.id, snapshot: 1, locator: '图 3' },
  ];
  document('A', 'owner', 2, citations);
  const latest = snapshot(first.id, 2, '第 12 页已更正。');
  add(latest);
  sources.associate(library, first.id, 'A', false);
  document('A', 'owner', 3);
  document('A', 'owner', 4, citations, 2);
  expect(sources.citations(library, 'A', 2)).toEqual(citations);
  expect(sources.citations(library, 'A', 3)).toEqual([]);
  expect(sources.documentIds(library, first.id)).toEqual([]);
  expect(sources.get(library, first.id)).toEqual(latest);
  const destination = join(dir, 'restored');
  restoreStorage(backupStorage(dir), destination);
  const restored = openStorage(destination);
  try {
    const copy = restored.documents.sources;
    expect(copy.get(library, first.id, 1)).toEqual({ ...first, collectorId: connection.id, agentName: connection.name });
    expect(copy.get(library, first.id)).toEqual(latest);
    expect(copy.citations(library, 'A', 4)).toEqual(citations);
    expect(copy.grants(library, first.id)).toEqual([]);
    expect(copy.access(library, first.id, connection.id)).toBe('none');
    expect(sources.access(library, first.id, connection.id)).toBe('write');
  } finally {
    restored.close();
  }
});

test('citation verification scans each distinct library, source, snapshot and quote once across inherited copies', () => {
  const { db, add, document, store, other } = fixture();
  add(snapshot('paper', 1, '共同原文、另一条'));
  add(snapshot('paper', 2, '共同原文、第二版'));
  add(snapshot('other-paper', 1, '共同原文、另一份'));
  store.transaction(() => store.sources.append(other, snapshot('paper', 1, '共同原文、另一个库'), 'other', 'other', null));
  const pin = { sourceId: 'paper', snapshot: 1, quote: '共同原文', locator: 'p1' };
  const citations = [pin, { ...pin, locator: 'p2' }, { ...pin, snapshot: 2 },
    { ...pin, sourceId: 'other-paper' }, { ...pin, quote: '另一条' }];
  document('foreign', 'other', 2, [pin]);
  for (let version = 2; version <= 12; version++) document('A', 'owner', version, citations);
  // Count substring comparisons rather than using wall-clock limits on CI.
  let checks = 0;
  db.function('instr', { deterministic: true }, (text, quote) => {
    checks++;
    return String(text).indexOf(String(quote)) + 1;
  });
  verifySources(db);
  expect(checks).toBe(5);
  const change = db.prepare("UPDATE revision_citations SET quote=? WHERE document_id='A' AND version=6 AND ordinal=0");
  for (const invalid of ['第二版', '另一个库', '另一份', '']) {
    expect(change.run(invalid).changes).toBe(1);
    expect(() => verifySources(db)).toThrow(/citation quote/i);
  }
});

test('every quoted passage must match the pinned snapshot before backup and isolated restore', () => {
  const { dir, db, add, document, library } = fixture();
  const quote = '甲\r\n乙\r丙\n丁';
  const pin = { sourceId: 'paper', snapshot: 1, locator: '第 12 页' };
  add(snapshot('paper', 1, '原文 ' + quote + '。'));
  add(snapshot('paper', 2, '不同快照'));
  document('A', 'owner', 2, [pin, { ...pin, quote }]);
  document('A', 'owner', 3, [pin, { ...pin, quote }]);
  const good = backupStorage(dir);
  const target = join(dir, 'valid');
  restoreStorage(good, target);
  const copy = openStorage(target);
  try {
    expect(copy.documents.sources.citations(library, 'A', 3)).toEqual([pin, { ...pin, quote }]);
  } finally {
    copy.close();
  }

  const damage = db.prepare('UPDATE revision_citations SET quote=? WHERE version=2 AND ordinal=1');
  for (const wrong of [quote.replace('\r\n', '\n'), '不同快照']) {
    expect(damage.run(wrong).changes).toBe(1);
    expect(() => backupStorage(dir)).toThrow(/citation quote/i);
  }
  // A checksum computed after logical damage cannot diagnose the incorrect quotation.
  const damaged = directory();
  const file = join(damaged, 'snapshot.sqlite');
  db.prepare('VACUUM INTO ?').run(file);
  writeFileSync(join(damaged, 'sha256'), createHash('sha256').update(readFileSync(file)).digest('hex') + '\n');
  const failed = join(dir, 'failed');
  expect(() => restoreStorage(damaged, failed)).toThrow(/citation quote/i);
  expect(existsSync(join(failed, 'prism.db'))).toBe(false);
  expect(() => openStorage(failed)).toThrow(/Incomplete restore/);
});

test('snapshot gaps and changed restored citations fail integrity checks before publication', () => {
  const { dir, db, add, document } = fixture();
  add(snapshot('paper'));
  add(snapshot('paper', 2));
  add(snapshot('paper', 3));
  const citation = { sourceId: 'paper', snapshot: 1, locator: '第 12 页' };
  document('A', 'owner', 2, [citation]);
  document('A', 'owner', 3);
  document('A', 'owner', 4, [citation], 2);
  db.exec("UPDATE revision_citations SET locator='第 13 页' WHERE version=4");
  expect(() => backupStorage(dir)).toThrow(/Restored citations/);
  db.exec("UPDATE revision_citations SET locator='第 12 页' WHERE version=4");
  db.exec('DROP TRIGGER retain_snapshot; DELETE FROM source_snapshots WHERE version=2');
  expect(db.prepare('PRAGMA foreign_key_check').get()).toBeUndefined();
  expect(() => backupStorage(dir)).toThrow(/Incomplete source history/);
  const snapshotDir = directory();
  const file = join(snapshotDir, 'snapshot.sqlite');
  db.prepare('VACUUM INTO ?').run(file);
  writeFileSync(join(snapshotDir, 'sha256'), createHash('sha256').update(readFileSync(file)).digest('hex') + '\n');
  const destination = join(dir, 'damaged');
  expect(() => restoreStorage(snapshotDir, destination)).toThrow(/Incomplete source history/);
  expect(existsSync(join(destination, 'prism.db'))).toBe(false);
});
