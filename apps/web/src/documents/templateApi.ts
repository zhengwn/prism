import type { Template, TemplateList, TemplateWrite } from '@prism/contracts';

export type TemplateAgent = { id: string; name: string };

export class TemplateError extends Error {
  constructor(readonly reason: string, readonly latest?: Template) {
    super(reason);
  }
}

async function request<T>(path: string, signal: AbortSignal, input?: TemplateWrite): Promise<T> {
  const response = await fetch('/api/v1/templates' + path, {
    cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    ...(input && {
      method: path ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' },
      body: JSON.stringify(input),
    }),
  });
  if (response.status === 401) throw new TemplateError('expired');
  const result = await response.json();
  if (!response.ok) throw new TemplateError(result.error, result.latest);
  return result;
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
  return request<Template>(id ? '/' + encodeURIComponent(id) : '', signal, input);
}
