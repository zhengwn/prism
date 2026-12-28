// Run from the repository root after building. Never read a service data directory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempDisposableSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Documents, markdownExport } from '../packages/core/dist/index.js';
import { openStorage } from '../packages/database/dist/index.js';
import { docId, owner, seed } from './scale-fixture.mjs';

function timings(samples) {
  const sorted = samples.toSorted((a, b) => a - b);
  const mid = (sorted.length - 1) / 2;
  return { n: samples.length, medianMs: +((sorted[Math.floor(mid)] + sorted[Math.ceil(mid)]) / 2).toFixed(3),
    maxMs: +sorted.at(-1).toFixed(3) };
}

export async function measure(directory, count) {
  const storage = openStorage(directory, { create: false });
  const store = storage.documents;
  const docs = new Documents(store);
  const actor = { authorize: () => storage.agents.grant('synthetic') };
  const print = (task, stats) => console.log(JSON.stringify({ node: process.version, count, task, ...stats }));
  const search = (body, who = owner) => docs.discovery.run(who, { limit: 10, ...body });
  async function sample(task, n, run) {
    const samples = [];
    let value;
    for (let i = 0; i < n; i++) {
      const start = performance.now();
      value = await run(i);
      samples.push(performance.now() - start);
    }
    print(task, { ...timings(samples), ...(value?.total !== undefined && { total: value.total }) });
    return value;
  }
  try {
    const library = store.library(owner);
    assert.equal(storage.auth.owner()?.id, owner);
    assert.equal(actor.authorize()?.id, 'reader');
    const nodes = store.tree.snapshot(library).nodes;
    assert.equal(nodes.length, count);
    assert.ok(nodes.every(node => node.version === 10));
    const sources = store.searchIndex.sourceIds(library, null).length;
    assert.equal(sources, count * 2);
    const leaf = docId(110);
    assert.equal(docs.history(owner, leaf, {}).items.length, 10);
    print('database', { bytes: statSync(join(directory, 'prism.db')).size, sources,
      revisions: nodes.reduce((total, node) => total + node.version, 0) });
    await sample('ownerReadPath', 20, () => docs.readPath(owner, leaf));
    const scoped = await sample('agentRead', 20, () => docs.read(actor, leaf));
    assert.equal(scoped.id, leaf);
    await sample('agentList', 10, () => docs.list(actor, { parentId: docId(10) }));
    const scope = await sample('agentScope', 5, () => docs.tree.agentScope(owner, 'reader'));
    await sample('recent', 5, () => docs.reviews.changes(owner, { latest: '1' }));
    const branch = await sample('branchChanges', 5, () => docs.reviews.changes(owner, { rootId: docId(0) }));
    assert.equal(branch.items.length, 20);
    assert.ok(branch.items.every(row => row.documentId === docId(0) || row.path[0]?.id === docId(0)));
    const single = await sample('leafChanges', 5, () => docs.reviews.changes(owner, { rootId: leaf }));
    assert.equal(single.items.length, 10);
    assert.ok(single.items.every(row => row.documentId === leaf));
    await sample('history', 20, () => docs.history(owner, leaf, {}));
    const runs = count === 50000 ? 3 : 5;
    const missing = await sample('missingTag', runs, () => search({ tag: '不存在' }));
    assert.equal(missing.total, 0);
    const filtered = await sample('tag', runs, () => search({ tag: '组10' }));
    assert.equal(filtered.total, count / 100);
    const limited = await sample('agentText', runs, () => search({ query: '离线' }, actor));
    assert.equal(limited.total, scope.visibleDocuments);
    assert.ok(limited.total < count);
    const narrow = await sample('rareText', runs, () => search({ query: '窄样本命中' }));
    assert.equal(narrow.total, count / 100);
    // Every head mentions installation, but none describes a launch failure.
    const miss = await sample('expandedMiss', runs, () => search({ query: '上次安装完打开不了，最后怎么解决的？' }));
    assert.equal(miss.total, 0);
    const broad = await sample('expandedSources', runs, () => search({ query: '原始资料安装步骤' }));
    assert.equal(broad.expanded, true);
    assert.equal(broad.total, sources);
    assert.ok(broad.items.every(item => item.kind === 'source'));
    const query = { query: '离线' };
    const first = await sample('commonText', runs, () => search(query));
    assert.equal(first.total, count);
    const more = await sample('commonNext', runs, () => search({ ...query, cursor: first.next }));
    assert.equal(new Set([...first.items, ...more.items].map(hit => hit.id)).size, 20);
    function project(mode, task) {
      const start = performance.now();
      const files = markdownExport(store, owner, undefined, mode);
      const elapsed = performance.now() - start;
      assert.equal(files.length, count * 3 + 1);
      const hash = createHash('sha256');
      for (const file of files) hash.update(file.path).update('\0').update(file.content).update('\0');
      const digest = hash.digest('hex');
      print(task, { ms: +elapsed.toFixed(2), files: files.length, digest });
      return digest;
    }
    // Compare the deterministic seed before introducing wall-clock timestamps.
    const initial = project('audit', 'audit');
    assert.equal(project('incremental', 'incremental'), initial);
    const saved = await sample('write', 20, i => docs.write(owner, leaf, {
      requestId: 'edit' + i, baseVersion: 10 + i, title: 'Atlas update ' + i,
    }));
    assert.equal(saved.version, 30);
    const latest = docs.reviews.changes(owner, { latest: '1', limit: '1' }).items[0];
    assert.equal(latest.documentId, leaf);
    assert.equal(latest.version, saved.version);
    const edited = project('incremental', 'editedIncremental');
    assert.notEqual(edited, initial);
    assert.equal(project('audit', 'editedAudit'), edited);
    print('memory', { peakMiB: Math.round(process.resourceUsage().maxRSS / 1024) });
  } finally {
    docs.attachments.close();
    storage.close();
  }
}

if (import.meta.main) {
  const count = Number(process.argv[2] ?? 1000);
  const temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'prism-scale-'));
  try {
    const directory = join(temp.path, 'sample');
    seed(directory, count);
    await measure(directory, count);
  } finally {
    temp.remove();
  }
}
