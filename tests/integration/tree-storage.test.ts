import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { Agents, Documents } from '../../packages/core/src/index.js';
import { agentStore, createAgentTables } from '../../packages/database/src/agents.js';
import { createAuthTables } from '../../packages/database/src/auth.js';
import { createDocumentTables, createRevisionRestores } from '../../packages/database/src/documents.js';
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
  const { dir, db, add } = fixture();
  const root = add('Root');
  const branch = add('Branch', root.id);
  const leaf = add('Leaf', branch.id);
  add('Other root', null, 'other');
  // Simulate damaged stored relationships in the isolated fixture, leaving a healthy root in each library.
  db.exec('DROP TRIGGER valid_document_parent');
  db.prepare('UPDATE documents SET parent_id=? WHERE id=?').run(leaf.id, branch.id);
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
