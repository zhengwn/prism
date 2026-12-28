import type { Template, TemplateList, TemplateWrite } from '@prism/contracts';
import { apiFetch, requireSuccess, writeRevision } from '@/lib/request';

export type TemplateAgent = { id: string; name: string };

export class TemplateError extends Error {
  constructor(readonly reason: string, readonly latest?: Template) {
    super(reason);
  }
}

async function request<T>(path: string, signal: AbortSignal): Promise<T> {
  const response = await apiFetch('/templates' + path, { signal });
  await requireSuccess(response, TemplateError);
  return response.json();
}

export function listTemplates(after: string | null, signal: AbortSignal) {
  return request<TemplateList>(after ? '?after=' + encodeURIComponent(after) : '', signal);
}

export function templateAgents(signal: AbortSignal) {
  return request<{ items: TemplateAgent[] }>('/agents', signal);
}

export function readTemplate(id: string, version: number | undefined, signal: AbortSignal) {
  return request<Template>('/' + encodeURIComponent(id) + (version ? '?version=' + version : ''), signal);
}

export function saveTemplate(id: string | undefined, input: TemplateWrite, signal: AbortSignal) {
  return writeRevision<Template>('/templates' + (id ? '/' + encodeURIComponent(id) : ''), {
    signal, body: input, method: id ? 'PATCH' : 'POST',
  }, TemplateError, id, value => typeof value.name === 'string' && typeof value.markdown === 'string'
    && typeof value.description === 'string' && [value.fields, value.agentIds].every(list =>
      Array.isArray(list) && list.every(item => typeof item === 'string')));
}
