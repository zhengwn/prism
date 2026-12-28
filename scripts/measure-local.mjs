// Run after pnpm build. Use a fresh database and a local export, regardless of the service environment.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempDisposableSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { publishMarkdown } from '../apps/server/dist/export-files.js';
import { sourceLimits } from '../packages/contracts/dist/index.js';
import { Documents } from '../packages/core/dist/index.js';
import { backupStorage, openStorage } from '../packages/database/dist/index.js';

const owner = 'local-sample';
const now = () => process.hrtime.bigint();
const ms = (start, end = now()) => Number(end - start) / 1e6;
const rounds = 20;

function distribution(values) {
  const sorted = values.sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = (sorted[middle] + sorted[Math.floor((sorted.length - 1) / 2)]) / 2;
  const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1];
  return { n: values.length, p50Ms: Number(median.toFixed(2)), p95Ms: Number(p95.toFixed(2)) };
}

// Record the second writer's transaction attempt separately from validation and request preparation.
if (!isMainThread) {
  const storage = openStorage(workerData.data, { create: false });
  const docs = new Documents(storage.documents);
  const write = storage.documents.transaction;
  let attempt;
  storage.documents.transaction = work => {
    attempt = now();
    return write(work);
  };
  parentPort.on('message', version => {
    if (version === 'stop') {
      storage.close();
      parentPort.close();
      return;
    }
    const requestId = randomUUID();
    const start = now();
    docs.write(owner, workerData.id, { requestId, baseVersion: version, markdown: '修订 ' + version });
    parentPort.postMessage({ attempt, duration: ms(start) });
  });
  parentPort.postMessage('ready');
} else {
  const temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'prism-measure-'));
  try {
    await measure(temp.path);
  } finally {
    temp.remove();
  }
}

async function measure(root) {
  const data = join(root, 'db');
  const storage = openStorage(data);
  const store = storage.documents;
  const docs = new Documents(store);
  let writer;
  try {
    storage.auth.createOwner(owner, 'Sample', 'disabled');
    const chunk = Buffer.alloc(sourceLimits.chunkBytes, 65);
    const file = { id: randomUUID(), name: 'sample.bin', size: 4 * 1024 ** 2 };
    for (let offset = 0; offset < file.size; offset += chunk.length) {
      docs.attachments.upload(owner, { ...file, offset }, chunk);
    }
    const markdown = '离线启动记录。A typical entry about development and review. '.repeat(12);
    const pages = Array.from({ length: 500 }, (_, i) => docs.write(owner, null, {
      title: 'Atlas ' + i, markdown: markdown + i, requestId: randomUUID(), baseVersion: 0,
      ...(i === 0 && { uploadIds: [file.id] }),
    }));
    const first = [], next = [], missing = [];
    for (let i = 0; i < rounds; i++) {
      const query = { query: 'typical', limit: 10 };
      const start = now();
      const result = await docs.discovery.run(owner, query);
      first.push(ms(start));
      assert.equal(result.total, pages.length);
      assert.ok(result.next);
      const more = now();
      const continuation = await docs.discovery.run(owner, { ...query, cursor: result.next });
      next.push(ms(more));
      assert.equal(continuation.items.length, 10);
      assert.equal(new Set([...result.items, ...continuation.items].map(hit => hit.id)).size, 20);
      const absent = now();
      const filtered = await docs.discovery.run(owner, { tag: '未标记' });
      missing.push(ms(absent));
      assert.equal(filtered.total, 0);
    }
    const publish = mode => publishMarkdown(store, owner, join(root, 'copy'), false, undefined, mode);
    const cold = now();
    publish('audit');
    const initialExportMs = ms(cold);
    writer = new Worker(new URL(import.meta.url), { workerData: { data, id: pages[1].id } });
    await once(writer, 'message');
    const saves = [], exports = [], publishToCommit = [];
    let overlaps = 0;
    const commit = store.delivery.commit;
    for (let version = 1; version <= rounds; version++) {
      const response = once(writer, 'message');
      let locked, installed, committed;
      store.delivery.commit = (key, generation, files, install, previous) => {
        const manifest = commit(key, generation, files, () => {
          locked = now();
          writer.postMessage(version);
          install();
          installed = now();
        }, previous);
        committed = now();
        return manifest;
      };
      const start = now();
      publish('incremental');
      exports.push(ms(start));
      const [save] = await response;
      // The lock is still held when install() returns. Timing after COMMIT
      // could count a save that started after SQLite had released the lock.
      if (save.attempt >= locked && save.attempt < installed) overlaps++;
      saves.push(save.duration);
      publishToCommit.push(ms(locked, committed));
    }
    writer.postMessage('stop');
    const [status] = await once(writer, 'exit');
    assert.equal(status, 0);
    writer = undefined;
    const backup = now();
    const snapshot = backupStorage(data);
    const backupMs = ms(backup);
    console.log(JSON.stringify({
      node: process.version, platform: process.platform, arch: process.arch, documents: pages.length,
      attachmentBytes: file.size, first: distribution(first), next: distribution(next), missingTag: distribution(missing),
      initialExportMs, incremental: distribution(exports), publishToCommit: distribution(publishToCommit),
      concurrentSave: distribution(saves), overlaps, backupMs, snapshotBytes: statSync(join(snapshot, 'snapshot.sqlite')).size,
      maxRssKiB: process.resourceUsage().maxRSS,
    }, null, 2));
  } finally {
    if (writer) await writer.terminate();
    docs.attachments.close();
    storage.close();
  }
}
