import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { openStorage } from '../packages/database/dist/index.js';

export const owner = 'sample-owner';
export const docId = i => 'd' + String(i).padStart(6, '0');
export const sourceId = i => 's' + String(i).padStart(6, '0');
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
// Keep the fixture reproducible and older than the real-time edits in the benchmark.
const stamp = Date.UTC(2024, 0, 1);

// Batch synthetic history through the storage adapter. No existing instance can be opened here.
export function seed(directory, count) {
  assert.ok([1000, 10000, 50000].includes(count));
  mkdirSync(directory, { mode: 0o700 });
  const storage = openStorage(directory);
  const store = storage.documents;
  try {
    storage.auth.createOwner(owner, 'Sample', 'disabled');
    const library = store.library(owner);
    for (let start = 0; start < count; start += 250) {
      store.transaction(() => {
        for (let i = start; i < start + 250; i++) {
          const id = docId(i);
          const parentId = i < 10 ? null : docId(i < 110 ? i % 10 : 10 + i % 100);
          const createdAt = stamp + i * 100;
          // Nine edits to the title retain the original paragraph, then a substantive revision.
          const draft = '测试记录 ' + id;
          const body = '## 验证范围\n\n仅在测试机 A 验证首次离线启动。版本记录 ' + id
            + '。未测试升级安装。\n\nRebuilding the frontend alone did not fix the missing runtime.'
            + (i % 100 === 10 ? ' 窄样本命中。' : '')
            + (i % 25 === 11 ? '\n\n[项目概览](#doc/' + docId(i % 10) + ')' : '');
          for (let version = 1; version <= 10; version++) {
            const current = version === 10;
            const page = {
              id, parentId, version, createdAt, updatedAt: createdAt + version, authorId: owner,
              title: (current ? 'Atlas ' : '初稿 ' + version + ' ') + id,
              markdown: current ? body : draft,
              ...(current && { tags: ['组' + i % 100], properties: [{ name: '平台', state: 'value', value: 'OS' + i % 4 }] }),
            };
            store.append(library, page, id + '-' + version, digest(page), owner, null);
            store.references.index(library, id, version, version > 1 && !current ? 1 : undefined);
            if (current) store.templates.metadata(library, id, version, page);
          }
          if (!i) storage.agents.create(owner, 'reader', id, 'Reader', 'read', 'synthetic', stamp, null);
          if (i % 200 === 100) store.tree.setPermission(library, id, 'reader', 'none');
          for (let j = i * 2; j < i * 2 + 2; j++) {
            const source = sourceId(j);
            const text = '原始资料 ' + source + '。运行环境、安装步骤与日志摘录。Build report for ' + id;
            store.sources.append(library, {
              id: source, title: '记录 ' + source, author: 'sample', text, hasText: true, url: '', published: '',
              collectorId: owner, collectedAt: createdAt + j % 2, version: 1,
            }, digest(['text', text, 'sample']), owner, null);
            store.sources.associate(library, source, id, true);
            if (i % 10 === 0) store.sources.grant(library, source, 'reader', 'read');
          }
        }
      });
      if ((start + 250) % 5000 === 0) console.error('Seeded', start + 250, 'documents');
    }
  } finally {
    storage.close();
  }
}
