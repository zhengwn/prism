import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { Agents, Documents } from '../../packages/core/src/index.js';
import { agentStore, createAgentTables } from '../../packages/database/src/agents.js';
import { createAuthTables } from '../../packages/database/src/auth.js';
import { createDocumentTables, createRevisionRestores, documentStore } from '../../packages/database/src/documents.js';
import { backupStorage, openStorage, restoreStorage, upgradeStorage } from '../../packages/database/src/index.js';
import { createOAuthTables } from '../../packages/database/src/oauth.js';
import { Database } from '../../packages/database/src/sqlite.js';

function directory() {
  const path = mkdtempSync(join(tmpdir(), 'prism-tree-'));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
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
  db.exec("INSERT INTO users(id, username, credential) VALUES ('other', 'Other', 'disabled')");
  const store = storage.documents;
  const docs = new Documents(store);
  const agents = new Agents(storage.agents);
  const library = store.library('owner')!;
  const other = store.library('other')!;
  const add = (title: string, parentId: string | null = null, owner = 'owner') =>
    docs.write(owner, null, { title, parentId, markdown: '私有正文', baseVersion: 0, requestId: randomUUID() });
  return { dir, db, store, tree: store.tree, docs, agents, library, other, add };
}

function schemaSeven(dir: string) {
  const db = new Database(join(dir, 'prism.db'));
  try {
    db.exec(`PRAGMA application_id = 0x5052534d;
      PRAGMA user_version = 7;
      CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP) STRICT;
      INSERT INTO schema_migrations(version) VALUES(1),(2),(3),(4),(5),(6),(7);`);
    createAuthTables(db);
    createDocumentTables(db);
    createAgentTables(db);
    db.exec(`ALTER TABLE agent_connections ADD COLUMN oauth_client_id TEXT
      CHECK (oauth_client_id IS NULL OR length(oauth_client_id) > 0)`);
    createOAuthTables(db);
    createRevisionRestores(db);
    db.exec(`BEGIN;
      INSERT INTO users VALUES('owner','original','placeholder',1);
      INSERT INTO documents(library_id,id,access,created_at,current_version)
        SELECT id,'root','private',1,3 FROM libraries;
      INSERT INTO documents(library_id,id,parent_id,access,created_at,current_version)
        SELECT id,'child','root','inherit',1,1 FROM libraries;
      INSERT INTO revisions SELECT id,'root',1,'Atlas','原文','owner',1,'first','unused',NULL FROM libraries;
      INSERT INTO revisions SELECT id,'root',2,'更名','修订','owner',2,'edit','unused',NULL FROM libraries;
      INSERT INTO revisions SELECT id,'root',3,'Atlas','原文','owner',3,'restore','unused',NULL FROM libraries;
      INSERT INTO revisions SELECT id,'child',1,'清单','','owner',4,'child','unused',NULL FROM libraries;
      INSERT INTO revision_restores SELECT id,'root',3,1,'恢复原文' FROM libraries;
      COMMIT;`);
    const manager = new Agents(agentStore(db));
    const issue = (access: string) => manager.create('owner', { rootId: 'root', name: access, access });
    const active = ['read', 'create', 'write'].map(issue);
    const revoked = issue('read');
    manager.revoke('owner', revoked.connection.id);
    return { active, revoked };
  } finally {
    db.close();
  }
}

test('schema 7 grants become explicit root settings only, preserving identity and restore provenance', () => {
  const dir = directory();
  const { active, revoked } = schemaSeven(dir);
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  const backup = new Database(join(upgradeStorage(dir)!, 'snapshot.sqlite'), { readOnly: true });
  try {
    expect(backup.prepare('PRAGMA user_version').get()?.user_version).toBe(7);
    expect(backup.prepare("SELECT 1 FROM sqlite_schema WHERE name='document_permissions'").get()).toBeUndefined();
  } finally {
    backup.close();
  }
  const storage = openStorage(dir);
  try {
    const library = storage.documents.library('owner')!;
    const { tree } = storage.documents;
    const agents = new Agents(storage.agents);
    expect(tree.version(library)).toBe(1);
    expect(tree.snapshot(library).rules).toHaveLength(3);
    for (const { connection, apiKey } of active) {
      expect(agents.authenticate(apiKey).authorize()).toEqual({
        id: connection.id, name: connection.name, access: connection.access, revokedAt: null, owner: 'owner',
      });
      expect(tree.topology(library, connection.id)).toEqual([
        { id: 'root', parentId: null, setting: connection.access === 'read' ? 'read' : 'write' },
        { id: 'child', parentId: 'root', setting: null },
      ]);
    }
    expect(() => agents.authenticate(revoked.apiKey)).toThrow('unauthorized');
    expect(tree.topology(library, revoked.connection.id).every(node => node.setting === null)).toBe(true);
    expect(storage.documents.history(library, 'root', null, 1)[0])
      .toMatchObject({ version: 3, restoredFrom: 1, restoreReason: '恢复原文' });
  } finally {
    storage.close();
  }
});

test('a failed tree migration leaves the old hierarchy guard, permissions and version intact', () => {
  const dir = directory();
  schemaSeven(dir);
  const db = new Database(join(dir, 'prism.db'));
  try {
    db.exec("CREATE TRIGGER stop_migration BEFORE INSERT ON schema_migrations BEGIN SELECT RAISE(ABORT, 'stopped'); END");
    expect(() => upgradeStorage(dir)).toThrow(/stopped/);
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(7);
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='document_permissions'").get()).toBeUndefined();
    expect(db.prepare("SELECT count(*) AS n FROM agent_connections WHERE revoked_at IS NULL").get()?.n).toBe(3);
    expect(() => db.exec("UPDATE documents SET parent_id=NULL, access='private' WHERE id='child'")).toThrow(/immutable/);
    db.exec('DROP TRIGGER stop_migration');
    expect(upgradeStorage(dir)).toBeTruthy();
  } finally {
    db.close();
  }
});

test('tree versions count only effective structural and explicit setting changes in one library', () => {
  const { tree, docs, agents, library, other, add } = fixture();
  expect(tree.version(library)).toBe(1);
  const root = add('Atlas');
  const child = add('Note', root.id);
  expect(tree.version(library)).toBe(3);
  const { connection } = agents.create('owner', { name: 'Reader', rootId: root.id });
  expect(tree.version(library)).toBe(4);
  agents.rotate('owner', connection.id);
  docs.write('owner', root.id, { requestId: 'edit', title: '改名', baseVersion: 1 });
  tree.move(library, child.id, root.id);
  tree.setPermission(library, root.id, connection.id, 'read');
  expect(tree.snapshot(library)).toEqual({
    treeVersion: 4,
    nodes: [
      { id: root.id, parentId: null, title: '改名', version: 2 },
      { id: child.id, parentId: root.id, title: 'Note', version: 1 },
    ],
    agents: [{ id: connection.id, name: 'Reader', access: 'read' }],
    rules: [{ documentId: root.id, agentId: connection.id, setting: 'read' }],
  });
  tree.setPermission(library, child.id, connection.id, 'none');
  expect(tree.version(library)).toBe(5);
  tree.setPermission(library, child.id, connection.id, 'write');
  expect(tree.version(library)).toBe(6);
  tree.setPermission(library, child.id, connection.id, 'inherit');
  tree.setPermission(library, child.id, connection.id, 'inherit');
  expect(tree.version(library)).toBe(7);
  agents.revoke('owner', connection.id);
  expect(tree.snapshot(library)).toMatchObject({ treeVersion: 8, rules: [], agents: [] });
  expect(tree.topology(library, connection.id).every(node => node.setting === null)).toBe(true);
  expect(() => tree.setPermission(library, root.id, connection.id, 'read')).toThrow(/inactive/);
  expect(tree.version(other)).toBe(1);
});

test('point reads and paginated browsing resolve only live paths for the current connection', () => {
  const { tree, docs, agents, library, other, add } = fixture();
  const root = add('Entry');
  const first = add('First', root.id);
  const hidden = add('Exception', root.id);
  const last = add('Last', root.id);
  const outside = add('Private', null, 'other');
  const reopened = add('Reopened', hidden.id);
  const { apiKey, connection: { id } } = agents.create('owner', { name: 'Reader', rootId: root.id });
  const reader = agents.authenticate(apiKey);
  const second = agents.authenticate(agents.create('owner', { name: 'Other', rootId: root.id }).apiKey);
  tree.setPermission(library, hidden.id, id, 'none');
  tree.setPermission(library, reopened.id, id, 'write');
  docs.write('owner', last.id, { requestId: 'routes', baseVersion: 1,
    markdown: [root, hidden, outside, reopened, reopened].map(page => '#doc/' + page.id).join(' ') });
  const topology = vi.spyOn(tree, 'topology');
  const snapshot = vi.spyOn(tree, 'snapshot');
  const lineage = vi.spyOn(tree, 'lineage');
  expect(docs.read(reader, last.id).markdown).toBe(
    `#doc/${root.id} #unavailable #unavailable #doc/${reopened.id} #doc/${reopened.id}`);
  expect(lineage).toHaveBeenCalledTimes(4);
  expect(docs.read(second, last.id).markdown).toContain('#doc/' + hidden.id);
  const next = docs.list(reader, { parentId: root.id, limit: '1' }).next;
  expect(next).toBe(first.id);
  expect(docs.list(reader, { parentId: root.id, after: next })).toMatchObject({ items: [{ id: last.id }], next: null });
  expect(docs.list(reader, { after: root.id }).items).toMatchObject([{ id: reopened.id, access: 'read', parentId: null }]);
  expect(docs.tree.agentScope('owner', id).visibleDocuments).toBe(4);
  expect(topology).not.toHaveBeenCalled();
  expect(snapshot).not.toHaveBeenCalled();
  tree.move(library, first.id, hidden.id);
  expect(() => docs.read(reader, first.id)).toThrow('missing');
  expect(() => docs.list(reader, { parentId: root.id, after: next })).toThrow('missing');
  tree.setPermission(library, hidden.id, id, 'read');
  expect(() => docs.list(reader, { after: reopened.id })).toThrow('missing');
  expect(docs.read(reader, first.id).parentId).toBe(hidden.id);
  expect(tree.lineage(other, id, outside.id)).toEqual([]);
  expect(tree.scope(other, id)).toBeUndefined();
  agents.revoke('owner', id);
  expect(() => docs.read(reader, last.id)).toThrow('unauthorized');
  expect(tree.lineage(library, id, last.id)).toEqual([]);
  expect([...tree.browse(library, id, null, null, 5)]).toEqual([]);
  expect([...tree.browse(library, id, root.id, null, 5)]).toEqual([]);
  expect(tree.scope(library, id)).toBeUndefined();
});

test('large sets of route targets fall back to one projection while retaining independent entry points', () => {
  const { tree, docs, agents, library, add } = fixture();
  const root = add('Entry');
  const privatePage = add('Private');
  const nested = add('Visible', privatePage.id);
  const { apiKey, connection: { id } } = agents.create('owner', { name: 'Reader', rootId: root.id });
  const reader = agents.authenticate(apiKey);
  tree.setPermission(library, nested.id, id, 'read');
  const missing = Array.from({ length: 600 }, (_, i) => '#doc/missing-' + i);
  docs.write('owner', root.id, { requestId: 'links', baseVersion: 1,
    markdown: [...missing, '#doc/' + root.id, '#doc/' + nested.id, '#doc/' + privatePage.id].join(' ') });
  const topology = vi.spyOn(tree, 'topology');
  const lineage = vi.spyOn(tree, 'lineage');
  expect(docs.read(reader, root.id).markdown).toBe(
    '#unavailable '.repeat(missing.length) + `#doc/${root.id} #doc/${nested.id} #unavailable`);
  expect(lineage.mock.calls.length).toBeLessThan(missing.length);
  expect(topology).toHaveBeenCalledExactlyOnceWith(library, id);
  tree.setPermission(library, nested.id, id, 'none');
  expect(docs.read(reader, root.id).markdown).not.toContain(nested.id);
});

test('a concurrent revocation and move cannot mix two permission views within a read or list', () => {
  const { tree, db, docs, agents, library, add } = fixture();
  const root = add('Entry');
  const child = add('Child', root.id);
  const outside = add('Private');
  const { apiKey, connection: { id } } = agents.create('owner', { name: 'Reader', rootId: root.id });
  const reader = agents.authenticate(apiKey);
  const lineage = tree.lineage;
  const paths = vi.spyOn(tree, 'lineage');
  const race = (page: string, parent: string) => paths.mockImplementationOnce((...args) => {
    const rows = lineage(...args);
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE document_permissions SET setting='none' WHERE library_id=? AND agent_id=?").run(library, id);
    db.prepare("UPDATE documents SET parent_id=?,access='inherit' WHERE library_id=? AND id=?").run(parent, library, page);
    db.exec('COMMIT');
    return rows;
  });
  race(outside.id, root.id);
  expect(docs.list(reader, { parentId: root.id }).items.map(item => item.id)).toEqual([child.id]);
  expect(() => docs.list(reader, { parentId: root.id })).toThrow('missing');
  tree.setPermission(library, root.id, id, 'read');
  race(child.id, outside.id);
  expect(docs.read(reader, child.id).parentId).toBe(root.id);
  expect(() => docs.read(reader, child.id)).toThrow('missing');
});

test('a linked page and its backlink use the same revision across a concurrent rename', () => {
  const { tree, store, db, docs, agents, add } = fixture();
  const writer = new Documents(documentStore(db));
  const root = add('Entry');
  const child = docs.write('owner', null, { requestId: 'child', parentId: root.id, baseVersion: 0,
    title: 'Before', markdown: `[Entry](#doc/${root.id})` });
  docs.write('owner', root.id, { requestId: 'link', baseVersion: 1, markdown: `[Child](#doc/${child.id})` });
  const reader = agents.authenticate(agents.create('owner', { name: 'Reader', rootId: root.id }).apiKey);
  const lineage = vi.spyOn(tree, 'lineage');
  const topology = vi.spyOn(tree, 'topology');
  const target = store.references.target;
  vi.spyOn(store.references, 'target').mockImplementationOnce((...args) => {
    const result = target(...args);
    writer.write('owner', child.id, { requestId: 'rename', baseVersion: 1, title: 'After' });
    return result;
  });
  const graph = (title: string, revision: number) => {
    const entry = { documentId: child.id, title, revision };
    return { links: [entry], backlinks: [entry] };
  };
  expect(docs.references(reader, root.id)).toMatchObject(graph('Before', 1));
  expect(topology).toHaveBeenCalledTimes(1);
  expect(lineage).not.toHaveBeenCalled();
  expect(docs.references(reader, root.id)).toMatchObject(graph('After', 2));
});

test('literal subtree search cannot combine a former location with a later title', () => {
  const { tree, db, docs, agents, library, add } = fixture();
  const other = documentStore(db);
  const writer = new Documents(other);
  const root = add('Entry');
  const oldParent = add('Old folder', root.id);
  const child = add('Before', oldParent.id);
  const reader = agents.authenticate(agents.create('owner', { name: 'Reader', rootId: root.id }).apiKey);
  const topology = tree.topology;
  vi.spyOn(tree, 'topology').mockImplementationOnce((...args) => {
    const result = topology(...args);
    other.tree.move(library, child.id, root.id);
    writer.write('owner', child.id, { requestId: 'rename', baseVersion: 1, title: 'After' });
    return result;
  });
  expect(docs.search(reader, 'After', oldParent.id).items).toEqual([]);
  expect(docs.search(reader, 'After', root.id).items).toMatchObject([{ documentId: child.id, revision: 2 }]);
});

test('scope reports a synchronized document and source setting change as one update', () => {
  const { tree, db, docs, agents, add } = fixture();
  const writer = new Documents(documentStore(db));
  const root = add('Entry');
  const { id } = agents.create('owner', { name: 'Editor', access: 'write', rootId: root.id }).connection;
  const source = docs.sources.write('owner', null, { requestId: 'collect', baseVersion: 0,
    title: 'Source', text: 'Excerpt', documentId: root.id, documentVersion: 1 });
  const { baseVersion, treeVersion, sourceVersion } = docs.tree.permissions('owner', root.id);
  const scope = tree.scope;
  vi.spyOn(tree, 'scope').mockImplementationOnce((...args) => {
    const result = scope(...args);
    writer.tree.apply('owner', root.id, 'permissions', { requestId: 'sync', agentId: id, setting: 'read',
      baseVersion, treeVersion, sourceVersion, syncSourceIds: [source.id] });
    return result;
  });
  const levels = (access: string) => ({ documents: [{ access }], sources: [{ access }] });
  expect(docs.tree.agentScope('owner', id)).toMatchObject(levels('write'));
  expect(docs.tree.agentScope('owner', id)).toMatchObject(levels('read'));
});

test('each local attachment chunk checks one live binding without loading the document body', async () => {
  const { tree, store, db, docs, agents, add } = fixture();
  const writer = new Documents(documentStore(db));
  const root = add('Entry');
  const reader = agents.authenticate(agents.create('owner', { name: 'Reader', rootId: root.id }).apiKey);
  docs.attachments.upload('owner', { id: 'file', name: 'note', size: 2, offset: 0 }, Buffer.from('AB'));
  const page = docs.write('owner', root.id, { requestId: 'attach', baseVersion: 1, uploadIds: ['file'] });
  const file = page.attachments![0]!;
  const read = vi.spyOn(store, 'read');
  const lineage = tree.lineage;
  const paths = vi.spyOn(tree, 'lineage');
  const first = await docs.attachments.range(reader, file.id, 0, 1);
  expect(first).toMatchObject({ file, next: 1 });
  expect(Buffer.from(first.bytes).toString()).toBe('A');
  expect(paths).toHaveBeenCalledTimes(1);
  expect(read).not.toHaveBeenCalled();
  paths.mockImplementationOnce((...args) => {
    const rows = lineage(...args);
    writer.restore('owner', root.id, { requestId: 'restore', baseVersion: 2, sourceVersion: 1 });
    return rows;
  });
  expect(docs.attachments.file(reader, file.id)).toEqual(file);
  await expect(docs.attachments.range(reader, file.id, 1, 1)).rejects.toThrow('missing');
});

test('scope counts inherited leaves across independent removals and restores without loading leaf titles', () => {
  const { tree, store, docs, agents, library, add } = fixture();
  const root = add('Entry');
  const branch = add('Branch', root.id);
  const first = add('First', branch.id);
  add('Second', branch.id);
  const third = add('Third', root.id);
  const { id } = agents.create('owner', { name: 'Reader', rootId: root.id }).connection;
  const count = (following: number) => {
    const scope = docs.tree.agentScope('owner', id);
    expect(scope.visibleDocuments).toBe(following + 1);
    expect(scope.documents).toEqual([{ id: root.id, title: root.title, access: 'read', entry: true, following }]);
  };
  expect(tree.scope(library, id)?.nodes.map(node => node.id)).toEqual([root.id, branch.id]);
  count(4);
  store.trash.move(library, first.id, Date.now());
  count(3);
  store.trash.move(library, branch.id, Date.now());
  count(1);
  store.trash.move(library, third.id, Date.now());
  count(0);
  store.trash.restore(library, branch.id);
  count(2);
  store.trash.restore(library, first.id);
  count(3);
  store.trash.restore(library, third.id);
  count(4);
});

test('moves preserve order, permissions and content while rejecting cycles, identity changes and cross-library writes', () => {
  const { tree, docs, db, agents, add, library, other } = fixture();
  const a = add('A');
  const b = add('B', a.id);
  const c = add('C', b.id);
  const d = add('D');
  const foreign = add('Private', null, 'other');
  const { id } = agents.create('owner', { name: 'Writer', rootId: a.id, access: 'write' }).connection;
  tree.setPermission(library, c.id, id, 'none');
  const initial = tree.snapshot(library);
  expect(() => tree.move(library, a.id, a.id)).toThrow(/cycle/);
  expect(() => tree.move(library, a.id, c.id)).toThrow(/cycle/);
  expect(() => tree.move(library, b.id, foreign.id)).toThrow(/missing parent/);
  expect(() => tree.move(other, b.id, null)).toThrow(/Missing document/);
  expect(() => tree.setPermission(other, foreign.id, id, 'write')).toThrow();
  expect(() => tree.setPermission(library, foreign.id, id, 'read')).toThrow(/FOREIGN KEY/);
  expect(() => db.prepare("INSERT INTO document_permissions VALUES (?, ?, ?, 'inherit')").run(library, b.id, id))
    .toThrow(/CHECK/);
  expect(() => db.prepare("UPDATE documents SET id='new' WHERE id=?").run(b.id)).toThrow(/immutable/);
  expect(() => db.prepare('UPDATE documents SET seq=100 WHERE id=?').run(b.id)).toThrow(/immutable/);
  expect(() => db.prepare('UPDATE documents SET library_id=? WHERE id=?').run(other, b.id)).toThrow(/immutable/);
  expect(tree.snapshot(library)).toEqual(initial);
  expect(tree.snapshot(other).rules).toEqual([]);
  const access = db.prepare('SELECT access FROM documents WHERE id=?');
  tree.move(library, b.id, null);
  expect(access.get(b.id)?.access).toBe('private');
  tree.move(library, b.id, d.id);
  expect(access.get(b.id)?.access).toBe('inherit');
  expect(docs.read('owner', b.id)).toEqual({ ...b, parentId: d.id });
  expect(docs.read('owner', c.id)).toEqual(c);
  expect(tree.snapshot(library)).toEqual({
    ...initial, treeVersion: initial.treeVersion + 2,
    nodes: initial.nodes.map(node => node.id === b.id ? { ...node, parentId: d.id } : node),
  });
});

test('tree writes and revision writes share request IDs in the same transaction and library', () => {
  const { tree, store, docs, db, library, other, add } = fixture();
  const root = add('A');
  const child = docs.write('owner', null, { title: 'B', baseVersion: 0, requestId: 'create', parentId: root.id });
  const before = tree.snapshot(library);
  expect(() => store.transaction(() => {
    tree.move(library, child.id, null);
    tree.record(library, 'create', 'fingerprint', '{}');
  })).toThrow(/request already used/);
  expect(tree.snapshot(library)).toEqual(before);
  tree.record(library, 'move', 'fingerprint', '{"ok":true}');
  expect(tree.replay(library, 'move')).toEqual({ fingerprint: 'fingerprint', result: '{"ok":true}' });
  expect(tree.replay(other, 'move')).toBeUndefined();
  tree.record(other, 'create', 'other', '{}');
  expect(() => db.exec("UPDATE revisions SET request_id='move' WHERE request_id='create'")).toThrow(/immutable/);
  expect(() => db.exec("UPDATE tree_requests SET request_id='create' WHERE request_id='move'")).toThrow(/immutable/);
  expect(() => store.transaction(() => {
    store.append(library, { ...child, version: 2 }, 'move', 'other', 'owner', null);
  })).toThrow(/request already used/);
  expect(store.read(library, child.id)).toEqual(child);
});

test('backup and recovery reject a disconnected cycle even when SQLite and the file checksum are valid', () => {
  const { dir, db, add, docs, agents } = fixture();
  const root = add('Root');
  const branch = add('Branch', root.id);
  const leaf = add('Leaf', branch.id);
  const reader = agents.authenticate(agents.create('owner', { name: 'Reader', rootId: branch.id }).apiKey);
  add('Other root', null, 'other');
  // Simulate damaged stored relationships in the isolated fixture, leaving a healthy root in each library.
  db.exec('DROP TRIGGER valid_document_parent');
  db.prepare('UPDATE documents SET parent_id=? WHERE id=?').run(leaf.id, branch.id);
  expect(() => docs.read(reader, branch.id)).toThrow('missing');
  expect(docs.list(reader, {}).items).toEqual([]);
  expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
  expect(db.prepare('PRAGMA foreign_key_check').get()).toBeUndefined();
  expect(() => backupStorage(dir)).toThrow(/Invalid document hierarchy/);

  const snapshot = directory();
  const file = join(snapshot, 'snapshot.sqlite');
  db.prepare('VACUUM INTO ?').run(file);
  writeFileSync(join(snapshot, 'sha256'), createHash('sha256').update(readFileSync(file)).digest('hex') + '\n');
  const destination = join(dir, 'incomplete');
  expect(() => restoreStorage(snapshot, destination)).toThrow(/Invalid document hierarchy/);
  expect(existsSync(join(destination, 'prism.db'))).toBe(false);
});

test('recovery preserves moves and replay records but grants no document access to a revoked connection', () => {
  const { tree, store, agents, library, add, dir } = fixture();
  const root = add('A');
  const child = add('B');
  const { apiKey, connection } = agents.create('owner', { name: 'Reader', rootId: root.id });
  store.transaction(() => {
    tree.move(library, child.id, root.id);
    tree.setPermission(library, child.id, connection.id, 'read');
    tree.record(library, 'move', 'fingerprint', '{}');
  });
  const original = tree.snapshot(library);
  const destination = join(dir, 'restored');
  restoreStorage(backupStorage(dir), destination);
  const recovered = openStorage(destination);
  try {
    const copy = recovered.documents.tree;
    expect(copy.snapshot(library)).toEqual({
      treeVersion: original.treeVersion + 1, nodes: original.nodes, agents: [], rules: [],
    });
    expect(copy.topology(library, connection.id).every(node => node.setting === null)).toBe(true);
    expect(copy.replay(library, 'move')).toEqual(tree.replay(library, 'move'));
    expect(() => new Agents(recovered.agents).authenticate(apiKey)).toThrow('unauthorized');
    expect(tree.snapshot(library)).toEqual(original);
  } finally {
    recovered.close();
  }
});
