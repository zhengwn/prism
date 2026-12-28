import type {
  Attachment, LibraryPage, SourceList, SourcePermissionChange, SourcePermissions, SourceReceipt, SourceView,
  SourceWrite, UploadStatus,
} from '@prism/contracts';
import { apiFetch, matchesRevision, requireSuccess } from '@/lib/request';

export class SourceError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export async function request<T>(path: string, signal: AbortSignal, body?: object): Promise<T> {
  const response = await apiFetch('/' + path, { signal, body, timeoutMs: 30_000 });
  if (response.status === 413) throw new SourceError('too_large');
  await requireSuccess(response, SourceError);
  return response.json();
}

export function listSources(query: string, after: string | null, signal: AbortSignal) {
  const params = new URLSearchParams({ query });
  if (after) params.set('after', after);
  return request<SourceList>('sources?' + params, signal);
}

const path = (id: string) => 'sources/' + encodeURIComponent(id);

export function readSource(id: string, version: number | undefined, signal: AbortSignal) {
  return request<SourceView>(path(id) + (version === undefined ? '' : '?version=' + version), signal);
}

export function readOrigin(id: string, signal: AbortSignal) {
  return request<LibraryPage>('documents/' + encodeURIComponent(id), signal);
}

export async function saveSource(id: string | undefined, input: SourceWrite, signal: AbortSignal) {
  const result = await request<SourceReceipt>(id ? path(id) + '/snapshots' : 'sources', signal, input);
  // Initial deduplication may point at any visible version. An unchanged
  // append keeps its base version; a committed snapshot advances it by one.
  if (!matchesRevision(result, id) || typeof result.duplicate !== 'boolean'
      || (result.duplicate ? id !== undefined && result.version !== input.baseVersion
        : result.version !== input.baseVersion + 1)) throw new SourceError('unavailable');
  return result;
}

export function sourcePermissions(id: string, signal: AbortSignal) {
  return request<SourcePermissions>(path(id) + '/permissions', signal);
}

export function savePermission(id: string, input: SourcePermissionChange, signal: AbortSignal) {
  return request<unknown>(path(id) + '/permissions', signal, input);
}

export type UploadLimits = { maxBytes: number; chunkBytes: number };

export async function uploadLimits(signal: AbortSignal) {
  const limits = await request<UploadLimits>('uploads', signal);
  if (![limits.chunkBytes, limits.maxBytes].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new SourceError('unavailable');
  }
  return limits;
}

// On a lost response retry the same chunk, including its original offset and upload ID.
const pending = new WeakMap<File, { id: string; offset: number }>();

export async function uploadFile(file: File, signal: AbortSignal, limits?: UploadLimits,
    progress?: (offset: number) => void): Promise<string> {
  const { maxBytes, chunkBytes } = limits ?? await uploadLimits(signal);
  if (file.size > maxBytes) throw new SourceError('too_large');
  const upload = pending.get(file) ?? { id: crypto.randomUUID(), offset: 0 };
  pending.set(file, upload);
  do {
    const { id, offset } = upload;
    const params = new URLSearchParams({ name: file.name, size: String(file.size), offset: String(offset) });
    const end = Math.min(offset + chunkBytes, file.size);
    const result = await request<UploadStatus>('uploads/' + id + '?' + params, signal, file.slice(offset, end))
      .catch(error => {
        // Expired staging and storage failures require a fresh upload; a network error does not.
        if (error instanceof SourceError && ['missing', 'attachment_unavailable', 'request_reused'].includes(error.reason)) {
          pending.delete(file);
        }
        throw error;
      });
    if (result.id !== id || result.offset !== end || result.complete !== (end === file.size)) {
      throw new SourceError('unavailable');
    }
    upload.offset = end;
    progress?.(end);
  } while (upload.offset < file.size);
  pending.delete(file);
  return upload.id;
}

export async function downloadFile(file: Attachment, signal: AbortSignal) {
  const response = await fetch('/api/v1/attachments/' + encodeURIComponent(file.id), {
    cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
  });
  if (response.status === 401) throw new SourceError('expired');
  if (!response.ok) throw new SourceError('unavailable');
  const bytes = await response.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
  if (file.size !== bytes.byteLength || hex !== file.sha256) throw new SourceError('integrity');
  signal.throwIfAborted();
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  link.download = file.name.replace(/[\\/\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '_');
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}
