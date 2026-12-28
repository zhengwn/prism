export type ApiRequest = {
  signal?: AbortSignal;
  timeoutMs?: number;
  body?: object | undefined;
  method?: 'POST' | 'PATCH';
};

// Send once. Only the caller can decide whether to retry the same write or
// apply a new change after reviewing a conflict.
export async function apiFetch(path: string, { signal, timeoutMs = 15_000, body, method = 'POST' }: ApiRequest) {
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(timeoutMs);
  return fetch('/api/v1' + path, {
    cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    ...(body !== undefined && {
      method,
      headers: {
        'Content-Type': body instanceof Blob ? 'application/octet-stream' : 'application/json',
        'X-Prism-Request': 'web',
      },
      body: body instanceof Blob ? body : JSON.stringify(body),
    }),
  });
}

// An intermediary failure must not masquerade as an application rejection or
// supply a new base for a draft. The caller can then retry the original stamp.
const errors: Partial<Record<number, readonly string[]>> = {
  400: ['invalid'],
  404: ['missing'],
  409: ['conflict', 'request_reused', 'stale_preview', 'parent_trashed', 'anchor_missing', 'cursor_changed', 'skill_changed', 'duplicate'],
  413: ['invalid', 'too_large'],
  429: ['limited'],
  503: ['attachment_unavailable'],
};

// Leave successful responses untouched, including downloads.
export async function requireSuccess<Latest>(response: Response, Failure: new (reason: string, latest?: Latest) => Error,
    validConflict?: (reason: string, latest: Latest | undefined) => boolean) {
  if (response.status === 401) throw new Failure('expired');
  if (!response.ok) {
    const data: { error?: unknown; latest?: Latest } | null = await response.json();
    const { error, latest } = data ?? {};
    if (typeof error !== 'string' || !errors[response.status]?.includes(error)) throw new Failure('unavailable');
    if (latest !== undefined && ((error !== 'conflict' && error !== 'request_reused') ||
        !latest || typeof latest !== 'object' || !('version' in latest)
        || !Number.isSafeInteger(latest.version) || Number(latest.version) < 1)) throw new Failure('unavailable');
    if (validConflict && !validConflict(error, latest)) throw new Failure('unavailable');
    throw new Failure(error, latest);
  }
}

type Revision = { id: string; version: number };

export function matchesRevision(value: unknown, id?: string | null, version?: number): value is Revision {
  if (!value || typeof value !== 'object' || !('id' in value) || !('version' in value)) return false;
  return typeof value.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value.id) && (id == null || value.id === id)
    && typeof value.version === 'number' && Number.isSafeInteger(value.version) && value.version > 0
    && (version === undefined || value.version === version);
}

// Only discard a draft after receiving its committed revision. On creation the
// server may return a later head when reconciling an edited, already-saved draft.
export async function writeRevision<T extends Revision>(path: string, options: ApiRequest & { body: { baseVersion: number } },
    Failure: new (reason: string, latest?: T) => Error, id: string | null | undefined, valid: (value: T) => boolean): Promise<T> {
  const base = options.body.baseVersion;
  const response = await apiFetch(path, options);
  await requireSuccess(response, Failure, (reason, latest) => {
    if (latest === undefined) return reason !== 'conflict';
    return reason === (id == null ? 'request_reused' : 'conflict')
      && matchesRevision(latest, id) && latest.version > base && valid(latest);
  });
  const result: T = await response.json();
  if (!matchesRevision(result, id, base + 1) || !valid(result)) throw new Failure('unavailable');
  return result;
}
