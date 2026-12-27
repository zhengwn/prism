import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import type { SkillEntry } from '../../packages/contracts/src/index.js';
import { backupStorage, openStorage, restoreStorage, upgradeStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { schemaThirteen } from './storage-schema.js';

const draft: SkillEntry = {
  id: 'rule', version: 1, release: 0, action: 'draft', publishedVersion: null,
  name: '未发布', description: '复盘规则', body: '先查找已有材料。', updatedAt: 1, agentIds: [],
};
const first: SkillEntry = {
  ...draft, name: '交接', version: 2, release: 1, action: 'publish', publishedVersion: 2,
  body: '仅在授权范围内补充证据。', parentId: 'project', templateId: 'report', agentIds: ['a', 'b'], updatedAt: 2,
};
const unseen: SkillEntry = {
  ...draft, version: 3, release: 1, publishedVersion: 2, name: '私有改动', body: '草稿修改', updatedAt: 3,
};
const disabled: SkillEntry = {
  ...unseen, version: 4, action: 'disable', publishedVersion: null, updatedAt: 4,
};
const rollback: SkillEntry = {
  ...first, action: 'rollback', rollbackFrom: 2, version: 5, release: 2, publishedVersion: 5, agentIds: ['c'], updatedAt: 5,
};

function fixture() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'prism-skills-'));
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
  const docs = storage.documents;
  const library = docs.library('owner')!;
  const other = docs.library('other')!;
  const skills = docs.skills;
  function setup(owner: string, root: string, template: string) {
    const key = docs.library(owner)!;
    docs.transaction(() => {
      docs.append(key, {
        id: root, version: 1, parentId: null, title: root, markdown: '测试文档', authorId: owner, createdAt: 1, updatedAt: 1,
      }, randomUUID(), 'synthetic', owner, null);
      docs.references.index(key, root, 1);
      docs.templates.save(key, {
        id: template, version: 1, agentIds: [], name: template, markdown: '', fields: [], description: '', updatedAt: 1,
      });
    });
  }
  setup('owner', 'project', 'report');
  setup('other', 'foreign', 'private');
  const agents = storage.agents;
  agents.create('owner', 'a', 'project', '读者', 'read', randomUUID(), 1, null);
  agents.create('owner', 'b', 'project', '整理助手', 'create', randomUUID(), 2, null);
  agents.create('owner', 'c', 'project', '修订助手', 'write', randomUUID(), 3, null);
  agents.create('other', 'foreign-agent', 'foreign', '其他', 'write', randomUUID(), 4, null);
  const save = (...versions: SkillEntry[]) => docs.transaction(() => {
    for (const version of versions) skills.save(library, version);
  });
  const propose = (release: number, agent: string, id: string, createdAt = 1) =>
    skills.suggest(library, draft.id, release, agent, { id, text: '建议' + id, createdAt });
  return { dir, db, close, docs, storage, agents, skills, library, other, save, propose };
}

test('private drafts do not change the published content, version or audience', () => {
  const { library, skills, save, agents } = fixture();
  save(draft);
  expect(skills.get(library, draft.id)).toEqual(draft);
  expect(skills.published(library, draft.id, null)).toBeUndefined();
  expect(skills.list(library, 'a', null, 1)).toEqual([]);
  save(first, unseen);
  expect(skills.get(library, draft.id)).toEqual({ ...unseen, agentIds: first.agentIds });
  expect(skills.get(library, draft.id, 1)).toEqual(draft);
  expect(skills.published(library, draft.id, null)).toEqual(first);
  expect(skills.list(library, null, null, 1)).toMatchObject([{ name: unseen.name, version: 3, release: 1 }]);
  for (const reader of first.agentIds) {
    const list = skills.list(library, reader, null, 1);
    expect(list).toMatchObject([{ name: first.name, version: 2, release: 1 }]);
    expect(list[0]).not.toHaveProperty('body');
    expect(list[0]).not.toHaveProperty('agentIds');
    expect(skills.published(library, draft.id, reader)).toEqual({ ...first, agentIds: [] });
  }
  expect(skills.published(library, draft.id, 'c')).toBeUndefined();
  agents.create('owner', 'later', 'project', '后来者', 'read', randomUUID(), 6, null);
  expect(skills.list(library, 'later', null, 1)).toEqual([]);
  agents.replace('owner', 'a', null, 7);
  expect(skills.get(library, draft.id, 2)?.agentIds).toEqual(['b']);
  expect(skills.get(library, draft.id)?.agentIds).toEqual(['b']);
  expect(skills.published(library, draft.id, 'a')).toBeUndefined();
});

test('disabling preserves the latest owner draft and rollback creates a release with independently chosen readers', () => {
  const { library, skills, save, docs } = fixture();
  save(draft, first, unseen, disabled);
  expect(skills.get(library, draft.id)).toEqual(disabled);
  expect(skills.published(library, draft.id, null)).toBeUndefined();
  expect(skills.list(library, 'b', null, 1)).toEqual([]);
  save(rollback);
  expect(skills.published(library, draft.id, 'b')).toBeUndefined();
  expect(skills.published(library, draft.id, null)).toEqual(rollback);
  expect(skills.published(library, draft.id, 'c')).toMatchObject({ version: 5, release: 2, body: first.body });
  const again = { ...rollback, version: 6, publishedVersion: 6, release: 3, rollbackFrom: 5, agentIds: ['a'] };
  save(again);
  docs.trash.move(library, 'project', 10);
  expect(skills.get(library, draft.id)).toEqual(again);
  expect(skills.versions(library, draft.id).map(v => [v.version, v.release, v.publishedVersion])).toEqual([
    [6, 3, 6], [5, 2, 5], [4, 1, null], [3, 1, 2], [2, 1, 2], [1, 0, null],
  ]);
});

test('directory filtering precedes pagination and isolates libraries, recommendation targets and grants', () => {
  const { library, other, skills, save } = fixture();
  const item: SkillEntry = { ...first, version: 1, publishedVersion: 1, agentIds: ['b'] };
  save({ ...draft, id: '0' }, { ...item, id: 'A' }, { ...item, id: 'B', agentIds: ['a'] }, { ...item, id: 'C' });
  skills.save(other, { ...draft, id: 'A', name: '其他库' });
  expect(skills.list(library, 'b', null, 1).map(s => s.id)).toEqual(['A']);
  expect(skills.list(library, 'b', 'A', 1).map(s => s.id)).toEqual(['C']);
  expect(skills.list(library, 'foreign-agent', null, 10)).toEqual([]);
  expect(skills.list(other, 'b', null, 10)).toEqual([]);
  expect(skills.get(other, 'A')?.name).toBe('其他库');
  expect(skills.get(other, 'C')).toBeUndefined();
  expect(skills.versions(other, 'C')).toEqual([]);
  for (const patch of [{ parentId: 'foreign' }, { templateId: 'private' }, { agentIds: ['foreign-agent'] }]) {
    expect(() => skills.save(library, { ...item, ...patch })).toThrow();
    expect(skills.get(library, item.id)).toBeUndefined();
  }
});

test('suggestions bind to an authorized release and retain the original agent after retirement', () => {
  const { library, other, skills, agents, save, propose } = fixture();
  save(draft, first, unseen);
  expect(() => propose(1, 'a', 'read-only')).toThrow();
  expect(() => propose(1, 'c', 'unapproved')).toThrow();
  expect(() => propose(2, 'b', 'not-released')).toThrow();
  expect(() => propose(1, 'foreign-agent', 'foreign')).toThrow();
  propose(1, 'b', 'B');
  save(disabled);
  expect(() => propose(1, 'b', 'disabled')).toThrow();
  save(rollback);
  expect(() => propose(1, 'b', 'outdated')).toThrow();
  propose(2, 'c', 'C', 2);
  agents.replace('owner', 'c', null, 11);
  expect(() => propose(2, 'c', 'revoked')).toThrow();
  expect(skills.suggestions(library, draft.id)).toEqual([
    { id: 'C', text: '建议C', release: 2, agentId: 'c', agentName: '修订助手', createdAt: 2 },
    { id: 'B', text: '建议B', release: 1, agentId: 'b', agentName: '整理助手', createdAt: 1 },
  ]);
  expect(skills.suggestions(other, draft.id)).toEqual([]);
});

test('invalid transitions and failed grant writes leave the owner head and grants intact', () => {
  const { db, library, skills, agents, save } = fixture();
  save(draft);
  for (const patch of [
    { release: 2 }, { publishedVersion: 1 }, { publishedVersion: null }, { version: 3, publishedVersion: 3 },
    { action: 'rollback' as const, rollbackFrom: 1 }, { agentIds: [] }, { agentIds: ['a', 'a'] },
  ]) expect(() => save({ ...first, ...patch })).toThrow();
  expect(skills.get(library, draft.id)).toEqual(draft);
  db.exec("CREATE TRIGGER stop_grant BEFORE INSERT ON skill_grants WHEN NEW.agent_id='b' BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  expect(() => save(first)).toThrow(/interrupted/);
  expect(db.prepare('SELECT count(*) AS n FROM skill_grants').get()?.n).toBe(0);
  db.exec('DROP TRIGGER stop_grant');
  save(first);
  expect(() => save({ ...unseen, publishedVersion: null })).toThrow();
  expect(() => save({ ...unseen, agentIds: ['a'] })).toThrow();
  save(unseen);
  expect(() => save({ ...disabled, body: 'changed' })).toThrow();
  save(disabled);
  expect(() => save({ ...rollback, body: 'forged' })).toThrow();
  expect(() => save({ ...rollback, rollbackFrom: 3, body: unseen.body })).toThrow();
  agents.replace('owner', 'c', null, 6);
  expect(() => save(rollback)).toThrow();
  expect(skills.get(library, draft.id)).toEqual(disabled);
  expect(() => db.exec("UPDATE skill_versions SET body='changed'")).toThrow(/immutable/);
  expect(() => db.exec('DELETE FROM skill_grants')).toThrow(/immutable/);
});

test('schema 12 upgrades explicitly and atomically without adding default skills or changing search results', () => {
  const { dir, db, close, library } = fixture();
  schemaThirteen(db);
  db.exec(`DROP TABLE skill_suggestions; DROP TABLE skill_grants; DROP TABLE skill_versions;
    DELETE FROM schema_migrations WHERE version=13; PRAGMA user_version=12;
    CREATE TRIGGER stop_skills BEFORE INSERT ON schema_migrations WHEN NEW.version=13
      BEGIN SELECT RAISE(ABORT,'interrupted'); END`);
  close();
  expect(() => openStorage(dir)).toThrow(/db:upgrade/);
  expect(() => upgradeStorage(dir)).toThrow(/interrupted/);
  const before = new Database(join(dir, 'prism.db'));
  try {
    expect(before.prepare('PRAGMA user_version').get()?.user_version).toBe(12);
    expect(before.prepare("SELECT 1 FROM sqlite_schema WHERE name='skill_versions'").get()).toBeUndefined();
    before.exec('DROP TRIGGER stop_skills');
  } finally {
    before.close();
  }
  const copy = new Database(join(upgradeStorage(dir)!, 'snapshot.sqlite'), { readOnly: true });
  try {
    expect(copy.prepare('PRAGMA user_version').get()?.user_version).toBe(12);
    expect(copy.prepare("SELECT 1 FROM sqlite_schema WHERE name='skill_grants'").get()).toBeUndefined();
  } finally {
    copy.close();
  }
  const upgraded = openStorage(dir);
  try {
    expect(upgraded.documents.skills.list(library, null, null, 10)).toEqual([]);
    expect(upgraded.documents.searchIndex.candidates(library, ['project'], [], ['测试'])).toEqual([
      { kind: 'document', id: 'project' },
    ]);
    expect(upgraded.agents.list('owner')).toHaveLength(3);
    expect(upgradeStorage(dir)).toBeUndefined();
  } finally {
    upgraded.close();
  }
});

test('backup and restore preserve drafts and suggestions but clear all previously effective connections', () => {
  const { dir, library, skills, save, propose } = fixture();
  save(draft, first, unseen);
  propose(1, 'b', 'B');
  const target = join(dir, 'restored');
  restoreStorage(backupStorage(dir), target);
  const copy = openStorage(target);
  try {
    const restored = copy.documents.skills;
    expect(restored.get(library, draft.id)).toEqual(unseen);
    expect(restored.published(library, draft.id, null)).toEqual({ ...first, agentIds: [] });
    expect(restored.published(library, draft.id, 'b')).toBeUndefined();
    expect(restored.suggestions(library, draft.id)).toEqual(skills.suggestions(library, draft.id));
    expect(skills.published(library, draft.id, 'b')).toBeDefined();
  } finally {
    copy.close();
  }
});

test('a valid SQLite checksum cannot hide a broken published pointer or an incomplete grant set', () => {
  const { dir, db, save } = fixture();
  save(draft, first, unseen);
  const snapshot = backupStorage(dir);
  db.exec("DROP TRIGGER retain_skill_grants; DELETE FROM skill_grants WHERE agent_id='a'");
  expect(db.prepare('PRAGMA foreign_key_check').get()).toBeUndefined();
  expect(() => backupStorage(dir)).toThrow(/skill grants/);
  const file = join(snapshot, 'snapshot.sqlite');
  const copy = new Database(file);
  try {
    copy.exec('DROP TRIGGER immutable_skill_versions; UPDATE skill_versions SET published_version=1 WHERE version=3');
    expect(copy.prepare('PRAGMA foreign_key_check').get()).toBeUndefined();
  } finally {
    copy.close();
  }
  writeFileSync(join(snapshot, 'sha256'), createHash('sha256').update(readFileSync(file)).digest('hex') + '\n');
  const target = join(dir, 'broken');
  expect(() => restoreStorage(snapshot, target)).toThrow(/skill history/);
  expect(existsSync(join(target, 'prism.db'))).toBe(false);
});
