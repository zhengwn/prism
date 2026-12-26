import type { DocumentSources, SourceAssociation, DocumentMatches, PageReferences } from '@prism/contracts';
import type { Children, HistoricalPage, LibraryPage, PageWrite, RestoreRevision, RevisionList } from '@prism/contracts';
import type { MovePreview, MoveRequest, PagePermissions, PermissionChange, TreeResult } from '@prism/contracts';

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

export function listRevisions(id: string, before: number | null, signal: AbortSignal) {
  return request<RevisionList>('/' + encodeURIComponent(id) + '/revisions' + (before ? '?before=' + before : ''), { signal });
}

export function readRevision(id: string, version: number, signal: AbortSignal) {
  return request<HistoricalPage>('/' + encodeURIComponent(id) + '/revisions/' + version, { signal });
}

export function restoreRevision(id: string, input: RestoreRevision) {
  return request<LibraryPage>('/' + encodeURIComponent(id) + '/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' },
    body: JSON.stringify(input),
  });
}

export function readPermissions(id: string, signal: AbortSignal) {
  return request<PagePermissions>('/' + encodeURIComponent(id) + '/permissions', { signal });
}

export function previewMove(id: string, parentId: string | null, signal: AbortSignal) {
  return request<MovePreview>('/' + encodeURIComponent(id) + '/move/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' },
    body: JSON.stringify({ parentId }), signal,
  });
}

export function changeTree(id: string, input: PermissionChange | MoveRequest, signal: AbortSignal) {
  const action = 'agentId' in input ? '/permissions' : '/move';
  return request<TreeResult>('/' + encodeURIComponent(id) + action, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' },
    body: JSON.stringify(input), signal,
  });
}

export function getReferences(id: string, version: number, signal: AbortSignal) {
  return request<PageReferences>('/' + encodeURIComponent(id) + '/references?version=' + version, { signal });
}

export function findPages(query: string, after: string | null, signal: AbortSignal) {
  const params = new URLSearchParams({ query });
  if (after) params.set('after', after);
  return request<DocumentMatches>('/lookup?' + params, { signal });
}

export function linkedSources(id: string, signal: AbortSignal, input?: SourceAssociation) {
  return request<DocumentSources>('/' + encodeURIComponent(id) + '/sources', {
    signal,
    ...(input && { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' },
      body: JSON.stringify(input) }),
  });
}

export function addEvidence(id: string, input: Pick<PageWrite, 'requestId' | 'baseVersion' | 'citation' | 'uploadIds'>, signal: AbortSignal) {
  return request<LibraryPage>('/' + encodeURIComponent(id), {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' },
    body: JSON.stringify(input), signal,
  });
}
