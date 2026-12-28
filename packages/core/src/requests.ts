import { createHash } from 'node:crypto';
import type { PageStore } from './page-store.js';
import type { TreeStore } from './visibility.js';
import { PageError } from './page-input.js';

export type WriteStore = Pick<PageStore, 'library' | 'transaction' | 'replay'> & {
  tree: Pick<TreeStore, 'record' | 'replay'>;
};

// Validated client identifiers never contain a colon. Key rotation keeps the same connection ID.
export function requestKey(id: string, agent?: string | null) {
  return agent ? 'agent:' + agent + ':' + id : id;
}

// Keep the field order and original payload of each operation compatible with existing receipts.
export function requestFingerprint(parts: readonly unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// Called inside the caller's write transaction, after authorizing the operation.
// Document revisions use their own receipts, sharing the same request namespace.
export function once<T extends object>(store: WriteStore, library: string, key: string,
    parts: readonly unknown[], apply: () => T, onReplay?: (receipt: T) => void): T {
  const fingerprint = requestFingerprint(parts);
  const prior = store.tree.replay(library, key);
  if (prior) {
    if (prior.fingerprint !== fingerprint) throw new PageError('request_reused');
    const receipt = JSON.parse(prior.result) as T;
    onReplay?.(receipt);
    return receipt;
  }
  if (store.replay(library, key)) throw new PageError('request_reused');
  const receipt = apply();
  store.tree.record(library, key, fingerprint, JSON.stringify(receipt));
  return receipt;
}
