import { createHash, randomUUID, type Hash } from 'node:crypto';
import {
  maxUploadBytes, sourceLimits, type Attachment, type AttachmentInventory, type AttachmentUse, type AttachmentUses, type UploadStatus,
} from '@prism/contracts';
import { ownerLibrary, type Actor } from './access.js';
import { AgentError } from './agents.js';
import { checked, type DeliveryStore, type ObjectBackend } from './delivery.js';
import type { PageStore } from './page-store.js';
import { fields, identifier, identifiers, pageLimit, positiveParam, PageError } from './page-input.js';
import { Visibility, type VisibilityStore } from './visibility.js';

type Kind = 'source' | 'document';
type Target = { kind: Kind; targetId: string; version: number; file: Attachment };
export interface AttachmentStore {
  bind(library: string, kind: Kind, id: string, version: number, copyFrom: number | null, files: Attachment[], removedIds?: string[]): void;
  list(library: string, kind: Kind, id: string, version: number): Attachment[];
  get(library: string, id: string): Target | undefined;
  writeChunk(key: string, offset: number, bytes: Uint8Array): void;
  finish(key: string, size: number, sha256: string): void;
  discard(key: string): void;
  read(file: Attachment, offset: number, length: number): Uint8Array;
}

export interface InventoryStore {
  scan(library: string): Promise<AttachmentInventory>;
  uses(library: string, attachmentId: string, after: number, limit: number): AttachmentUse[] | undefined;
}

type Upload = {
  key: string; name: string; size: number; offset: number; hash: Hash;
  chunks: Map<number, string>; sha256?: string; uploaded?: string; touched: number;
};
type Receipt = Attachment & { offsets: Uint32Array; touched: number; uploaded?: string };
const lifetime = 3600_000;

function badge(actor: Actor) {
  if (typeof actor === 'string') return 'owner:' + actor;
  const grant = actor.authorize();
  if (grant.access === 'read') throw new AgentError('forbidden');
  return 'agent:' + grant.id;
}

export function uploadIds(value: unknown): string[] {
  return value === undefined ? [] : identifiers(value, sourceLimits.files);
}

export function removalIds(value: unknown) {
  const ids = uploadIds(value);
  if (value !== undefined && !ids.length) throw new PageError('invalid');
  return ids;
}

function checkRange(file: Attachment, offset: number, length: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size
      || !Number.isSafeInteger(length) || length < 1 || length > sourceLimits.chunkBytes) throw new PageError('invalid');
}

type AttachmentDependencies = VisibilityStore & Pick<PageStore, 'transaction' | 'snapshot' | 'library' | 'summaries'> & {
  attachments: AttachmentStore;
  inventory: InventoryStore;
  delivery: Pick<DeliveryStore, 'read' | 'generation' | 'target'>;
};

export class Attachments {
  // Retain at most one verified object for a sequential MCP transfer. Every chunk still checks live access.
  private transfer: { id: string; digest: string; until: number; bytes: Uint8Array } | undefined;
  private readonly pending = new Map<string, Upload>();
  private readonly receipts = new Map<string, Receipt>();
  private committing: Set<string> | undefined;

  readonly maxBytes: number;

  constructor(private readonly store: AttachmentDependencies,
      maxBytes: number = sourceLimits.fileBytes,
      private readonly backend?: ObjectBackend) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error('Invalid maximum attachment size.');
    // Existing deployments may have a higher configured ceiling. Advertise and enforce the same effective limit.
    this.maxBytes = Math.min(maxBytes, maxUploadBytes);
  }

  private discard(id: string, upload: Upload) {
    this.pending.delete(id);
    if (!upload.sha256) this.store.attachments.discard(upload.key);
  }

  close() {
    for (const [id, item] of this.pending) this.discard(id, item);
    this.receipts.clear();
    this.transfer = undefined;
    this.backend?.close();
  }

  // Both document and source writes are synchronous. Only retire uploads after
  // SQLite has committed every binding, citation, index and idempotency record.
  transaction<T>(work: () => T) {
    const consumed = new Set<string>();
    const result = this.store.transaction(() => {
      this.committing = consumed;
      try { return work(); } finally { this.committing = undefined; }
    });
    for (const key of consumed) {
      const upload = this.pending.get(key);
      if (!upload?.sha256) continue;
      // Store only chunk boundaries for replay. Even the last start offset is
      // below 2^32 (8192 chunks of at most 512 KiB).
      this.receipts.set(key, {
        id: key, name: upload.name, size: upload.size, sha256: upload.sha256, touched: upload.touched,
        offsets: Uint32Array.from(upload.chunks.keys()), ...(upload.uploaded && { uploaded: upload.uploaded }),
      });
      this.pending.delete(key);
      if (this.receipts.size > 1024) this.receipts.delete(this.receipts.keys().next().value!);
    }
    return result;
  }

  // An upload is never a download capability. Its temporary ID is local to one actor and process.
  upload(actor: Actor, input: { id: string; name: string; size: number; offset: number }, bytes: Uint8Array): UploadStatus {
    const principal = badge(actor);
    const { name, size, offset } = input;
    const id = identifier(input.id);
    if (typeof name !== 'string' || !name.trim() || name.length > sourceLimits.attachmentName
        || name === '.' || name === '..' || /[\\/\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(name)
        || !Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(offset) || offset < 0
        || !(bytes instanceof Uint8Array) || offset + bytes.byteLength > size
        || (size > 0 && !bytes.byteLength)) throw new PageError('invalid');
    if (size > this.maxBytes || bytes.byteLength > sourceLimits.chunkBytes) throw new PageError('too_large');
    const key = principal + ':' + id;
    const now = Date.now();
    for (const [other, item] of this.receipts) {
      if (item.touched + lifetime <= now) this.receipts.delete(other);
    }
    const receipt = this.receipts.get(key);
    if (receipt) {
      const index = receipt.offsets.indexOf(offset);
      if (receipt.name !== name || receipt.size !== size || index < 0
          || (receipt.offsets[index + 1] ?? size) !== offset + bytes.length) throw new PageError('request_reused');
      let original: Uint8Array;
      try { original = this.store.attachments.read(receipt, offset, bytes.length); }
      catch { throw new PageError('attachment_unavailable'); }
      if (!Buffer.from(original).equals(bytes)) throw new PageError('request_reused');
      receipt.touched = now;
      return { id, offset: size, complete: true };
    }
    let active = 0;
    for (const [other, item] of this.pending) {
      if (item.touched + lifetime <= now) this.discard(other, item);
      else if (other.startsWith(principal + ':')) active++;
    }
    let upload = this.pending.get(key);
    if (!upload) {
      if (offset !== 0) throw new PageError('missing');
      // A single connection cannot occupy the whole queue. Reserve space for
      // the owner even when several connections are concurrently uploading.
      if (this.pending.size >= 512 || (typeof actor !== 'string' && (active >= 128 || this.pending.size >= 448))) {
        throw new PageError('limited');
      }
      upload = { name, size, key: randomUUID(), offset: 0, hash: createHash('sha256'), chunks: new Map(), touched: now };
    }
    if (upload.name !== name || upload.size !== size) throw new PageError('request_reused');
    const checksum = createHash('sha256').update(bytes).digest('hex');
    if (upload.chunks.has(offset)) {
      if (upload.chunks.get(offset) !== checksum) throw new PageError('request_reused');
    } else {
      if (offset !== upload.offset || upload.sha256) throw new PageError('invalid');
      // Reject a short chunk before it makes completion impossible. The caller
      // can retry at the same offset with enough bytes to fit the remaining slots.
      const slots = sourceLimits.chunks - upload.chunks.size - 1;
      if (size - offset - bytes.length > slots * sourceLimits.chunkBytes) throw new PageError('too_large');
      if (!upload.chunks.size) this.pending.set(key, upload);
      try {
        this.store.attachments.writeChunk(upload.key, offset, bytes);
        upload.hash.update(bytes);
        upload.chunks.set(offset, checksum);
        upload.offset += bytes.byteLength;
        if (upload.offset === size) {
          const digest = upload.hash.digest('hex');
          this.store.attachments.finish(upload.key, size, digest);
          upload.sha256 = digest;
        }
      } catch {
        this.discard(key, upload);
        throw new PageError('attachment_unavailable');
      }
    }
    upload.touched = now;
    return { id, offset: upload.offset, complete: Boolean(upload.sha256) };
  }

  private activeBackend() {
    const fingerprint = this.store.delivery.target();
    if (!fingerprint) return;
    if (fingerprint !== this.backend?.fingerprint) throw new PageError('attachment_unavailable');
    return this.backend;
  }

  async receive(actor: Actor, input: { id: string; name: string; size: number; offset: number }, bytes: Uint8Array,
      currentSession?: () => boolean) {
    const status = this.upload(actor, input, bytes);
    if (!status.complete) return status;
    const backend = this.activeBackend();
    if (!backend) return status;
    const key = badge(actor) + ':' + status.id;
    const upload = this.pending.get(key) ?? this.receipts.get(key);
    if (!upload?.sha256) throw new PageError('missing');
    if (upload.uploaded !== backend.fingerprint) {
      const file = { size: upload.size, sha256: upload.sha256 };
      try {
        await backend.put(file, checked(file, this.store.delivery.read(file, 0, file.size)));
      } catch {
        throw new PageError('attachment_unavailable');
      }
      // The same owner ID may now belong to a different Web session.
      if (currentSession && !currentSession()) throw new AgentError('unauthorized');
      badge(actor);
      if (this.activeBackend() !== backend) throw new PageError('attachment_unavailable');
      upload.uploaded = backend.fingerprint;
    }
    return status;
  }

  prepared(actor: Actor, ids: string[]) {
    return ids.map(id => {
      const key = badge(actor) + ':' + id;
      const item = this.pending.get(key) ?? this.receipts.get(key);
      if (!item?.sha256 || item.touched + lifetime <= Date.now()) throw new PageError('missing');
      const backend = this.activeBackend();
      if (backend && item.uploaded !== backend.fingerprint) throw new PageError('attachment_unavailable');
      // A duplicate collection also finishes a request without creating a binding.
      this.committing?.add(key);
      return { id: randomUUID(), name: item.name, size: item.size, sha256: item.sha256 };
    });
  }

  retained(library: string, kind: Kind, target: string, from: number, removed: string[]) {
    const previous = this.store.attachments.list(library, kind, target, from);
    const retained = previous.filter(file => !removed.includes(file.id));
    if (previous.length - retained.length !== removed.length) throw new PageError('invalid');
    return retained;
  }

  bind(actor: Actor, library: string, kind: Kind, target: string, version: number, from: number | null, ids: string[],
      removed: string[] = []) {
    const files = this.prepared(actor, ids);
    if (from && (files.length || removed.length)) {
      const retained = this.retained(library, kind, target, from, removed);
      if (retained.length + files.length > sourceLimits.files) throw new PageError('too_large');
    }
    try {
      this.store.attachments.bind(library, kind, target, version, from, files, removed);
    } catch {
      throw new PageError('attachment_unavailable');
    }
  }

  async inventory(actor: Actor): Promise<AttachmentInventory> {
    const library = ownerLibrary(this.store, actor);
    try {
      return await this.store.inventory.scan(library);
    } catch {
      throw new PageError('attachment_unavailable');
    }
  }

  uses(actor: Actor, id: string, query: Record<string, unknown> = {}): AttachmentUses {
    const library = ownerLibrary(this.store, actor);
    const { limit, after } = fields(query, ['after', 'limit']);
    const count = pageLimit(limit);
    const cursor = after === undefined ? 0 : positiveParam(after);
    const { generation, items } = this.store.snapshot(() => ({
      generation: this.store.delivery.generation(),
      items: this.store.inventory.uses(library, identifier(id), cursor, count + 1),
    }));
    if (!items) throw new PageError('missing');
    const more = items.length > count;
    if (more) items.pop();
    return { generation, items, next: more ? items.at(-1)!.seq : null };
  }

  file(actor: Actor, id: string) {
    // Resolve the path and current revision binding together. File I/O stays outside this snapshot.
    return this.store.snapshot(() => this.resolveFile(actor, id));
  }

  private resolveFile(actor: Actor, id: string) {
    const identity = typeof actor === 'string' ? { owner: actor } : actor.authorize();
    const library = this.store.library(identity.owner);
    if (!library) throw new PageError('missing');
    const target = this.store.attachments.get(library, identifier(id));
    if (!target) throw new PageError('missing');
    if ('id' in identity) {
      if (target.kind === 'source') {
        if (this.store.sources.access(library, target.targetId, identity.id) === 'none') throw new PageError('missing');
      } else {
        const visibility = Visibility.forAgent(this.store, library, identity.id, identity.access);
        visibility.access(target.targetId);
        const [page] = this.store.summaries(library, [target.targetId]);
        if (!page || !this.store.attachments.list(library, 'document', page.id, page.version).some(a => a.id === id)) {
          throw new PageError('missing');
        }
      }
    }
    return target.file;
  }

  async open(actor: Actor, id: string) {
    const file = this.file(actor, id);
    const backend = this.activeBackend();
    let remote: Uint8Array | undefined;
    if (backend) {
      try {
        remote = checked(file, await backend.get(file));
      } catch {
        // A verified local replica is retained for every committed object.
        remote = undefined;
      }
    }
    return (offset: number, length: number) => this.slice(this.file(actor, id), offset, length, remote);
  }

  async range(actor: Actor, id: string, offset: number, length: number) {
    const target = this.file(actor, id);
    checkRange(target, offset, length);
    const backend = this.activeBackend();
    if (!backend) return this.slice(target, offset, length);
    const previous = this.transfer;
    let bytes: Uint8Array;
    if (offset > 0 && previous?.id === id && previous.digest === target.sha256 && previous.until > Date.now()) {
      bytes = previous.bytes;
    } else {
      try { bytes = checked(target, await backend.get(target)); }
      catch { return this.read(actor, id, offset, length); }
    }
    const result = this.slice(this.file(actor, id), offset, length, bytes);
    this.transfer = result.next === null ? undefined : { id, digest: target.sha256, until: Date.now() + 30_000, bytes };
    return result;
  }

  read(actor: Actor, id: string, offset: number, length: number) {
    return this.slice(this.file(actor, id), offset, length);
  }

  private slice(file: Attachment, offset: number, length: number, remote?: Uint8Array) {
    checkRange(file, offset, length);
    try {
      const bytes = remote ? remote.subarray(offset, offset + length)
        : this.store.attachments.read(file, offset, Math.min(length, file.size - offset));
      return { file, bytes, next: offset + bytes.byteLength < file.size ? offset + bytes.byteLength : null };
    } catch {
      throw new PageError('attachment_unavailable');
    }
  }
}
