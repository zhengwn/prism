import type { Children, LibraryPage, PageWrite } from '@prism/contracts';

export class RequestError extends Error {
  constructor(readonly reason: string, readonly latest?: LibraryPage) {
    super(reason);
  }
}

async function request<T>(url: string, options: RequestInit): Promise<T> {
  const response = await fetch('/api/v1/documents' + url, {
    cache: 'no-store', credentials: 'same-origin', redirect: 'error', ...options,
    signal: AbortSignal.any([AbortSignal.timeout(15000), ...(options.signal ? [options.signal] : [])]),
  });
  if (response.status === 401) throw new RequestError('expired');
  const data = await response.json();
  if (!response.ok) throw new RequestError(data.error, data.latest);
  return data;
}

export function listPages(parent: string | null, after: string | null, signal: AbortSignal) {
  const params = new URLSearchParams();
  if (parent) params.set('parentId', parent);
  if (after) params.set('after', after);
  return request<Children>('?' + params, { signal });
}

export async function readPath(id: string, signal: AbortSignal) {
  const path: LibraryPage[] = [];
  const seen = new Set<string>();
  let current: string | null = id;
  while (current) {
    if (seen.has(current)) throw new RequestError('unavailable');
    seen.add(current);
    const page: LibraryPage = await request('/' + encodeURIComponent(current), { signal });
    path.unshift(page);
    current = page.parentId;
  }
  return path;
}

export function savePage(id: string | null, input: PageWrite) {
  return request<LibraryPage>(id ? '/' + encodeURIComponent(id) : '', {
    method: id ? 'PATCH' : 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' },
    body: JSON.stringify(input),
  });
}
