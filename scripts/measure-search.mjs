// A deterministic, isolated quality evaluation. Never load a service data directory or model.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createLibrary } from '../packages/core/dist/index.js';
import { openMemoryStorage } from '../packages/database/dist/index.js';

const owner = 'search-evaluation';
const hash = value => createHash('sha256').update(value).digest('hex');
const id = key => hash(key).slice(0, 32);
const stamp = Date.UTC(2025, 0, 1);

// Key-derived IDs keep tied results independent of insertion order and random UUIDs.
function seed(storage, { documents, sources }) {
  const keys = new Map();
  const store = storage.documents;
  storage.auth.createOwner(owner, 'Evaluation', 'disabled');
  const library = store.library(owner);
  store.transaction(() => {
    for (const { key, parent, ...content } of documents) {
      assert.ok(key && content.title && typeof content.markdown === 'string' && !keys.has(id(key)), key);
      if (parent) assert.equal(keys.get(id(parent))?.kind, 'document', key);
      keys.set(id(key), { key, kind: 'document' });
      const row = { ...content, id: id(key), parentId: parent ? id(parent) : null, authorId: owner,
        version: 1, createdAt: stamp, updatedAt: stamp };
      store.append(library, row, id(key), hash(JSON.stringify(row)), owner, null);
      store.references.index(library, row.id, 1);
      store.templates.metadata(library, row.id, 1, row);
    }
    for (const { key, ...content } of sources) {
      assert.ok(key && content.title && typeof content.text === 'string' && !keys.has(id(key)), key);
      keys.set(id(key), { key, kind: 'source' });
      const row = { author: '', published: '', url: '', ...content, id: id(key), collectorId: owner,
        version: 1, collectedAt: stamp, hasText: !!content.text };
      store.sources.append(library, row, hash(JSON.stringify(row)), owner, null);
    }
  });
  return keys;
}

const round = n => Number(n.toFixed(4));
const mean = (rows, fn) => rows.length ? round(rows.reduce((sum, row) => sum + fn(row), 0) / rows.length) : null;

// The first judgment is the preferred result. Other listed hits are also relevant.
function metrics(rows) {
  const positives = rows.filter(row => row.relevant.length);
  const negatives = rows.filter(row => !row.relevant.length);
  const gain = (relevant, key) => key === relevant[0] ? 3 : Number(relevant.includes(key));
  const dcg = (items, relevant) => items.slice(0, 5)
    .reduce((sum, key, i) => sum + gain(relevant, key) / Math.log2(i + 2), 0);
  const found = row => row.items.slice(0, 5).filter(key => row.relevant.includes(key)).length;
  return {
    positives: positives.length, negatives: negatives.length,
    first: positives.filter(row => row.items[0] === row.relevant[0]).length,
    empty: positives.filter(row => !row.items.length).length,
    falsePositives: negatives.filter(row => row.items.length).length,
    recallAt5: mean(positives, row => found(row) / row.relevant.length),
    precisionAt5: mean(positives, row => found(row) / Math.max(1, Math.min(5, row.items.length))),
    mrrAt10: mean(positives, row => {
      const rank = row.items.findIndex(key => row.relevant.includes(key));
      return rank < 0 ? 0 : 1 / (rank + 1);
    }),
    ndcgAt5: mean(positives, row => dcg(row.items, row.relevant) / dcg(row.relevant, row.relevant)),
  };
}

async function evaluate(filename, rounds, options) {
  const raw = readFileSync(new URL(filename, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const data = JSON.parse(raw);
  const baseline = JSON.parse(readFileSync(new URL('search-quality-baseline.json', import.meta.url), 'utf8'))[filename];
  assert.equal(hash(raw), baseline.sha256, 'The frozen judgments and baseline must refer to the same fixture');
  assert.equal(data.queries.length, baseline.items.length);
  const storage = openMemoryStorage();
  const { discovery, attachments } = createLibrary(storage.documents);
  try {
    const keys = seed(storage, data);
    const results = [];
    const samples = [];
    for (let n = 0; n <= rounds; n++) {
      for (const [i, { group, relevant, root, ...query }] of data.queries.entries()) {
        assert.ok(group && query.query && new Set(relevant).size === relevant.length);
        for (const key of relevant) {
          assert.ok(keys.has(id(key)), key);
          if (query.kind) assert.equal(keys.get(id(key)).kind, query.kind);
        }
        if (root) assert.equal(keys.get(id(root))?.kind, 'document');
        const request = { ...query, ...options, ...(root && { rootId: id(root) }), limit: 10 };
        const start = performance.now();
        const response = await discovery.run(owner, request);
        const elapsed = performance.now() - start;
        const items = response.items.map(hit => {
          const target = keys.get(hit.id);
          assert.equal(target.kind, hit.kind);
          return target.key;
        });
        assert.equal(new Set(items).size, items.length);
        assert.ok(Number.isSafeInteger(response.total) && response.total >= 0, query.query);
        assert.equal(items.length, Math.min(response.total, request.limit), query.query);
        assert.equal(Boolean(response.next), response.total > request.limit, query.query);
        const previous = baseline.items[i];
        if (options.strict || previous.length) {
          assert.equal(response.total, previous.length, query.query);
          assert.deepEqual(items.toSorted(), previous.toSorted(), query.query);
          assert.ok(!response.expanded, query.query);
        } else if (items.length) assert.equal(response.expanded, true, query.query);
        const row = { group, query: query.query, relevant, items, total: response.total, expanded: !!response.expanded };
        if (n === 0) results.push(row);
        else {
          assert.deepEqual(row, results[i], 'Unstable results on ' + query.query);
          samples.push(elapsed);
        }
      }
    }
    samples.sort((a, b) => a - b);
    const percentile = p => round(samples[Math.ceil(p * samples.length) - 1]);
    const groups = Object.entries(Object.groupBy(results, row => row.group));
    return {
      fixture: filename, sha256: hash(raw), node: process.version, options,
      documents: data.documents.length, sources: data.sources.length,
      baseline: metrics(results.map((row, i) => ({ ...row, items: baseline.items[i] }))),
      ...metrics(results), latencyMs: { samples: samples.length, p50: percentile(0.50), p95: percentile(0.95) },
      groups: Object.fromEntries(groups.map(([key, rows]) => [key, metrics(rows)])), results,
    };
  } finally {
    attachments.close();
    storage.close();
  }
}

const args = process.argv.slice(2);
assert.ok(args.every(arg => ['--holdout', '--probe', '--strict', '--quick'].includes(arg)), 'Use --holdout, --probe, --strict or --quick.');
assert.ok(!args.includes('--holdout') || !args.includes('--probe'), 'Select a single test set.');
const file = args.includes('--holdout') ? 'search-quality-holdout.json'
  : args.includes('--probe') ? 'search-quality-probe.json' : 'search-quality-cases.json';
const report = await evaluate(file, args.includes('--quick') ? 1 : 7, args.includes('--strict') ? { strict: true } : {});
console.log(JSON.stringify(report, null, 2));
