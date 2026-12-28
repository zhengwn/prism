import { createHash } from 'node:crypto';
import type { SearchResults } from '@prism/contracts';
import type { SearchInput } from './search-input.js';

export interface EmbeddingProvider {
  readonly key: string;
  embed(inputs: string[], signal: AbortSignal): Promise<number[][]>;
}

export interface VectorCache {
  vector(library: string, model: string, digest: string): number[] | undefined;
  remember(library: string, model: string, digest: string, vector: number[]): void;
}

// UTF-16 position in the masked body, absent for title passages. This is
// request-local and must not be inferred from a possibly repeated snippet.
export type Passage = { key: string; text: string; snippet: string; anchorId?: string; bodyOffset?: number };
export type Similarity = { passage: Passage; score: number };
type Result = { status: SearchResults['semantic']; matches: Map<string, Similarity> };

const digest = (input: string) => createHash('sha256').update(input).digest('hex');
const budget = 96;
const batchSize = 16;
const threshold = 0.65;

// Apply only to lexical hits. Keep purely semantic hits on their cosine scale.
export function semanticBoost(score: number) {
  if (!Number.isFinite(score) || score < threshold) return 0;
  const value = Math.min(score, 1);
  return value + 3 * (value - threshold) / (1 - threshold);
}

// Give each item a turn before a long body can take all 96 uncached slots.
// Regenerate the short prefix instead of keeping a paused text iterator per
// document. Preserve the order within each item, including for equal scores.
export function* balancedPassages<T>(items: readonly T[], render: (item: T) => Iterable<Passage>) {
  if (items.length === 1) {
    yield* render(items[0]!);
    return;
  }
  const deferred: T[] = [];
  const prefix = 2; // title and first body fragment
  for (const item of items) {
    let count = 0;
    for (const passage of render(item)) {
      if (count++ === prefix) {
        deferred.push(item);
        break;
      }
      yield passage;
    }
  }
  for (const item of deferred) {
    let count = 0;
    for (const passage of render(item)) if (count++ >= prefix) yield passage;
  }
}

function unit(values: number[]) {
  if (!Array.isArray(values) || !values.length || values.length > 4096) return;
  for (const value of values) if (!Number.isFinite(value)) return;
  const length = Math.hypot(...values);
  if (!length || !Number.isFinite(length)) return;
  const normalized = values.map(n => n / length);
  // A subnormal norm can round to a single coordinate. Normalize once
  // more at ordinary scale to retain a unit vector and a bounded cosine.
  if (length >= 2 ** -1022) return normalized;
  const correction = Math.hypot(...normalized);
  return normalized.map(n => n / correction);
}

// Content addressing allows unchanged passages to survive edits without promoting a late result to the current head.
export async function similar(provider: EmbeddingProvider, cache: VectorCache, library: string, scope: string,
    { query, cursor }: Pick<SearchInput, 'query' | 'cursor'>, passages: Iterable<Passage>,
    recheck: () => void, signal: AbortSignal): Promise<Result> {
  const matches = new Map<string, Similarity>();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const failed = (): Result => ({ matches: new Map(), status: 'unavailable' });
  const request = async (texts: string[]) => {
    recheck();
    if (timeout.aborted) return;
    // The caller's batch order binds each result to its content digest.
    // Adapters must not reorder or truncate the input before returning.
    Object.freeze(texts);
    let cancel!: () => void;
    const interrupted = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
    timeout.addEventListener('abort', cancel, { once: true });
    let vectors: number[][] | undefined;
    try {
      // A custom adapter may ignore its signal or settle after the deadline.
      vectors = await Promise.race([provider.embed(texts, timeout), interrupted]);
    } catch {
      // Local adapters can fail before returning a promise. The permission
      // check below must still run, independently of the provider's result.
    } finally {
      timeout.removeEventListener('abort', cancel);
    }
    recheck();
    if (timeout.aborted || !Array.isArray(vectors) || vectors.length !== texts.length) return;
    // Array.map would skip holes and let a partially missing batch reach the cache.
    return Array.from(vectors, unit);
  };
  // Search phrases are ephemeral. Only content vectors are persisted, never query text or query vectors.
  const needle = (await request([query]))?.[0];
  if (!needle) return failed();

  // A local model alias can change dimensions. Leave compatible older cache entries reusable.
  const model = digest(JSON.stringify([provider.key, scope, needle.length]));
  const legacy = digest(JSON.stringify([provider.key, scope]));
  const scores = new Map<string, number>();
  const scoreVector = (saved: number[] | undefined) => {
    if (saved?.length !== needle.length) return;
    const vector = unit(saved);
    if (vector) return needle.reduce((sum, value, i) => sum + value * vector[i]!, 0);
  };
  // Resolve cache hits as they arrive. Only the first occurrence per item of
  // each pending text needs to survive the model wait. An earlier uncached
  // passage still wins a tie with a later cached one.
  const positions = new Map<string, number>();
  const consider = (passage: Passage, score: number, order: number) => {
    if (score < threshold) return;
    const previous = matches.get(passage.key);
    if (previous && (score < previous.score || (score === previous.score && positions.get(passage.key)! <= order))) return;
    matches.set(passage.key, { score, passage });
    positions.set(passage.key, order);
  };
  const pending = new Map<string, { text: string; items: Map<string, { passage: Passage; order: number }> }>();
  let order = 0;
  let partial = false;
  for (const passage of passages) {
    order++;
    const key = digest(passage.text);
    let entry = pending.get(key);
    if (!entry) {
      const score = scores.get(key) ?? scoreVector(cache.vector(library, model, key) ?? cache.vector(library, legacy, key));
      if (score !== undefined) {
        scores.set(key, score);
        consider(passage, score, order);
        continue;
      }
      // Only fresh searches expand coverage. A continuation must not rerank its own earlier pages.
      if (cursor || pending.size >= budget) { partial = true; continue; }
      entry = { text: passage.text, items: new Map() };
      pending.set(key, entry);
    }
    if (!entry.items.has(passage.key)) entry.items.set(passage.key, { passage, order });
  }
  const entries = [...pending];
  for (let start = 0; start < entries.length; start += batchSize) {
    const batch = entries.slice(start, start + batchSize);
    const response = await request(batch.map(([, entry]) => entry.text));
    if (!response || response.some(v => v?.length !== needle.length)) return failed();
    batch.forEach(([key], i) => cache.remember(library, model, key, response[i]!));
  }
  // A concurrent request may have populated the immutable entry while the batch was in flight.
  for (const [key, entry] of pending) {
    const score = scoreVector(cache.vector(library, model, key));
    if (score === undefined) return failed();
    for (const item of entry.items.values()) consider(item.passage, score, item.order);
  }
  return { status: partial ? 'partial' : 'ready', matches };
}
