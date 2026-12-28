import { createHash } from 'node:crypto';
import type { RevisionSummary } from '@prism/contracts';

export type StoredObject = { size: number; sha256: string };
export type ExportDigest = { path: string; sha256: string };
type ExportHead = { id: string; version: number; hasAttachments: boolean };
export type ExportDocumentHead = ExportHead & Pick<RevisionSummary, 'confirmedAt' | 'restoredFrom' | 'restoreReason'> & {
  parentId: string | null;
  sourceIds: string[];
  hasCitations: boolean;
};
export interface ObjectBackend {
  readonly fingerprint: string;
  // Resolves only after a conditional write and verified read-back, including already present objects.
  put(file: StoredObject, bytes: Uint8Array): Promise<void>;
  get(file: StoredObject): Promise<Uint8Array>;
  close(): void;
}
export interface DeliveryStore {
  documentHeads(library: string): Iterable<ExportDocumentHead>;
  sourceHeads(library: string): Iterable<ExportHead & { title: string }>;
  target(): string | null;
  files(): StoredObject[];
  read(file: StoredObject, offset: number, length: number): Uint8Array;
  switchTarget(expected: string | null, target: string | null, files: StoredObject[]): void;
  generation(): number;
  // The header can invalidate a verified result, but cannot authorize publication.
  manifest(destination: string): string | undefined;
  ledger(destination: string): { generation: number; completedAt: number; manifest: string; files: ExportDigest[] } | undefined;
  // A null base requires a first publication. Omit it for unconditional ledger replacement.
  commit(destination: string, generation: number, files: ExportDigest[], publish?: () => void, previous?: ExportDigest[] | null): string;
}

export function checked(file: StoredObject, bytes: Uint8Array) {
  if (file.size !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
    throw new Error('Attachment content failed verification.');
  }
  return bytes;
}

// Offline operation. The database switches only after a full, verified copy and a final inventory comparison.
// Failed or interrupted attempts leave both stores intact and use conditional writes on retry.
export async function migrateAttachments(store: DeliveryStore, backend: ObjectBackend | undefined, operation: 's3' | 'local' | 'verify') {
  const previous = store.target();
  if (operation === 's3' && !backend) throw new Error('Missing explicit S3 configuration.');
  if (operation === 'verify' && previous && previous !== backend?.fingerprint) throw new Error('S3 configuration mismatch.');
  const target = operation === 's3' ? backend!.fingerprint : operation === 'local' ? null : previous;
  const files = store.files();
  for (const file of files) {
    // The local store checks the entire content even on an empty range.
    const bytes = store.read(file, 0, operation === 's3' ? file.size : 0);
    if (operation === 's3') await backend!.put(file, checked(file, bytes));
    else if (target) checked(file, await backend!.get(file));
  }
  // A file may have been damaged while we waited for the object store.
  if (target) for (const file of files) store.read(file, 0, 0);
  store.switchTarget(previous, target, files);
  return { backend: target ? 's3' : 'local', verified: files.length };
}
