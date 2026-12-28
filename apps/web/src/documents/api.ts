import type { DocumentSources, SourceAssociation, DocumentMatches, PageReferences } from '@prism/contracts';
import type { Children, HistoricalPage, LibraryPage, PageWithAncestors, PageWrite, RestoreRevision, RevisionList } from '@prism/contracts';
import type { MovePreview, MoveRequest, PagePermissions, PermissionChange, TreeResult } from '@prism/contracts';
import { apiFetch, matchesRevision, requireSuccess, writeRevision, type ApiRequest } from '@/lib/request';

export class RequestError extends Error {
  constructor(readonly reason: string, readonly latest?: LibraryPage) {
    super(reason);
  }
}

async function request<T>(url: string, options: ApiRequest): Promise<T> {
  const response = await apiFetch('/documents' + url, options);
  await requireSuccess(response, RequestError);
  return response.json();
}

export function listPages(parent: string | null, after: string | null, signal: AbortSignal) {
  const params = new URLSearchParams();
  if (parent) params.set('parentId', parent);
  if (after) params.set('after', after);
  return request<Children>('?' + params, { signal });
}

export async function readPath(id: string, signal: AbortSignal): Promise<PageWithAncestors> {
  const result = await request<PageWithAncestors | LibraryPage>('/' + encodeURIComponent(id) + '?ancestors=1', { signal });
  if ('page' in result) {
    if (result.page?.id !== id || !Array.isArray(result.ancestors)) throw new RequestError('unavailable');
    return result;
  }
  // An already open tab may outlive the server build. Older servers ignore the query flag.
  if (result.id !== id) throw new RequestError('unavailable');
  const ancestors: PageWithAncestors['ancestors'] = [];
  const seen = new Set([id]);
  let parent = result.parentId;
  while (parent) {
    if (seen.has(parent)) throw new RequestError('unavailable');
    seen.add(parent);
    const row = await request<LibraryPage>('/' + encodeURIComponent(parent), { signal });
    if (row.id !== parent) throw new RequestError('unavailable');
    ancestors.push({ id: row.id, title: row.title });
    parent = row.parentId;
  }
  return { page: result, ancestors: ancestors.reverse() };
}

function editable(page: LibraryPage) {
  return typeof page.title === 'string' && typeof page.markdown === 'string'
    && (page.parentId === null || typeof page.parentId === 'string')
    && (page.tags === undefined || (Array.isArray(page.tags) && page.tags.every(tag => typeof tag === 'string')))
    && (page.properties === undefined || (Array.isArray(page.properties) && page.properties.every(property =>
      typeof property?.name === 'string' && (property.state === 'value' ? typeof property.value === 'string'
        : ['unset', 'unverified', 'not_applicable'].includes(property.state)))))
    && (page.template === undefined || matchesRevision(page.template));
}

export function savePage(id: string | null, input: PageWrite) {
  return writeRevision('/documents' + (id ? '/' + encodeURIComponent(id) : ''), {
    method: id ? 'PATCH' : 'POST', body: input,
  }, RequestError, id, editable);
}

export function listRevisions(id: string, before: number | null, signal: AbortSignal) {
  return request<RevisionList>('/' + encodeURIComponent(id) + '/revisions' + (before ? '?before=' + before : ''), { signal });
}

export function readRevision(id: string, version: number, signal: AbortSignal) {
  return request<HistoricalPage>('/' + encodeURIComponent(id) + '/revisions/' + version, { signal });
}

export function restoreRevision(id: string, input: RestoreRevision) {
  return writeRevision('/documents/' + encodeURIComponent(id) + '/restore', { body: input }, RequestError, id, editable);
}

export function readPermissions(id: string, signal: AbortSignal) {
  return request<PagePermissions>('/' + encodeURIComponent(id) + '/permissions', { signal });
}

export function previewMove(id: string, parentId: string | null, signal: AbortSignal) {
  return request<MovePreview>('/' + encodeURIComponent(id) + '/move/preview', { body: { parentId }, signal });
}

export function changeTree(id: string, input: PermissionChange | MoveRequest, signal: AbortSignal) {
  const action = 'agentId' in input ? '/permissions' : '/move';
  return request<TreeResult>('/' + encodeURIComponent(id) + action, { body: input, signal });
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
  return request<DocumentSources>('/' + encodeURIComponent(id) + '/sources', { signal, body: input });
}

export function addEvidence(id: string, input: Pick<PageWrite,
  'requestId' | 'baseVersion' | 'citation' | 'uploadIds' | 'removeCitation' | 'removeAttachmentIds'>, signal: AbortSignal) {
  return writeRevision('/documents/' + encodeURIComponent(id), { method: 'PATCH', body: input, signal }, RequestError, id, editable);
}
