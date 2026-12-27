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

export type Passage = { key: string; text: string; snippet: string; anchorId?: string };
export type Similarity = { passage: Passage; score: number };
type Result = { status: SearchResults['semantic']; matches: Map<string, Similarity> };

const digest = (input: string) => createHash('sha256').update(input).digest('hex');
const budget = 96;
const batchSize = 16;

function unit(values: number[]) {
  if (!values.length || values.length > 4096 || !values.every(Number.isFinite)) return;
  const length = Math.hypot(...values);
  if (!length || !Number.isFinite(length)) return;
  return values.map(n => n / length);
}

// Content addressing allows unchanged passages to survive edits without promoting a late result to the current head.
export async function similar(provider: EmbeddingProvider, cache: VectorCache, library: string, scope: string,
    { query, cursor }: Pick<SearchInput, 'query' | 'cursor'>, passages: Iterable<Passage>,
    recheck: () => void, signal: AbortSignal): Promise<Result> {
  const model = digest(JSON.stringify([provider.key, scope]));
  const matches = new Map<string, Similarity>();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const failed = (): Result => ({ matches: new Map(), status: 'unavailable' });
  const pending = new Map<string, string>();
  const inputs: { key: string; passage: Passage }[] = [];
  let partial = false;
  for (const passage of passages) {
    const key = digest(passage.text);
    if (!pending.has(key) && !cache.vector(library, model, key)) {
      // Only fresh searches expand coverage. A continuation must not rerank its own earlier pages.
      if (cursor || pending.size >= budget) { partial = true; continue; }
      pending.set(key, passage.text);
    }
    inputs.push({ key, passage });
  }

  const request = async (texts: string[]) => {
    recheck();
    const vectors = await provider.embed(texts, timeout).catch(() => undefined);
    recheck();
    if (timeout.aborted || vectors?.length !== texts.length) return;
    return vectors.map(unit);
  };
  // Search phrases are ephemeral. Only content vectors are persisted, never query text or query vectors.
  const needle = (await request([query]))?.[0];
  if (!needle) return failed();
  const entries = [...pending];
  for (let start = 0; start < entries.length; start += batchSize) {
    const batch = entries.slice(start, start + batchSize);
    const response = await request(batch.map(([, text]) => text));
    if (!response || response.some(v => v?.length !== needle.length)) return failed();
    batch.forEach(([key], i) => cache.remember(library, model, key, response[i]!));
  }
  for (const { key, passage } of inputs) {
    const saved = cache.vector(library, model, key);
    const vector = saved && unit(saved);
    if (!vector || vector.length !== needle.length) return failed();
    const score = needle.reduce((sum, value, i) => sum + value * vector[i]!, 0);
    if (score >= 0.65 && score > (matches.get(passage.key)?.score ?? 0)) matches.set(passage.key, { score, passage });
  }
  return { status: partial ? 'partial' : 'ready', matches };
}
