import { execFileSync } from 'node:child_process';
import { expect, test } from 'vitest';

test('MCP evidence reuse keeps the full answer with fewer calls and a smaller structured response', () => {
  type Stats = { calls: number; utf8Bytes: number; responseBytes: number };
  type Scenario = 'handoff' | 'source' | 'empty' | 'revoked';
  const report = JSON.parse(execFileSync(process.execPath, ['scripts/measure-reuse.mjs'], { encoding: 'utf8' })) as
    Record<'baseline' | 'context', Record<Scenario, Stats>> & { questions: {
      rows: Array<{ names: string[]; relevant: string[] }>;
    } };
  expect(report.questions).toMatchObject({ positives: 16, hit1: 16, empty: 0, negative: 5, wrong: 0 });
  for (const { names, relevant } of report.questions.rows) {
    expect(names.every(key => relevant.includes(key))).toBe(true);
  }
  for (const key of ['handoff', 'source', 'revoked'] as const) {
    const before = report.baseline[key], after = report.context[key];
    expect(after.calls).toBe(1);
    expect(after.calls).toBeLessThan(before.calls);
    expect(after.utf8Bytes).toBeLessThan(before.utf8Bytes);
    expect(after.responseBytes).toBeLessThan(before.responseBytes);
  }
  expect(report.context.empty).toEqual(report.baseline.empty);
});

// Do not gate on timing. The runner also verifies each literal result set
// against the frozen pre-optimization run, including strict zero-hit cases.
test.each([
  { name: 'main', flags: [], size: 58, negatives: 10, first: 54, recall: 0.99, precision: 0.95, ranking: 0.97 },
  { name: 'diagnostic', flags: ['--holdout'], size: 25, negatives: 5, first: 23, recall: 0.92, precision: 0.92, ranking: 0.92 },
  { name: 'probe', flags: ['--probe'], size: 25, negatives: 5, first: 18, recall: 0.70, precision: 0.70, ranking: 0.70 },
])('offline retrieval quality on the fixed $name set', ({ flags, size, negatives, first, recall, precision, ranking }) => {
  function measure(args: string[]) {
    const output = execFileSync(process.execPath, ['scripts/measure-search.mjs', '--quick', ...args], { encoding: 'utf8' });
    return JSON.parse(output) as {
      positives: number; negatives: number; first: number; falsePositives: number;
      recallAt5: number; precisionAt5: number; mrrAt10: number; ndcgAt5: number;
      baseline: { recallAt5: number };
    };
  }
  const strict = measure([...flags, '--strict']);
  expect(strict.recallAt5).toBe(strict.baseline.recallAt5);
  const result = measure(flags);
  expect(result).toMatchObject({ positives: size, negatives, falsePositives: 0 });
  expect(result.first).toBeGreaterThanOrEqual(first);
  expect(result.recallAt5).toBeGreaterThanOrEqual(recall);
  expect(result.precisionAt5).toBeGreaterThanOrEqual(precision);
  expect(result.mrrAt10).toBeGreaterThanOrEqual(ranking);
  expect(result.ndcgAt5).toBeGreaterThanOrEqual(ranking);
});
