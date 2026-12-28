import { apiFetch } from '@/lib/request';

export async function request<T>(path: string, signal: AbortSignal, body?: object): Promise<T> {
  const response = await apiFetch(path, { signal, body, timeoutMs: 10_000 });
  if (!response.ok) throw new Error(response.status === 401 ? 'expired' : 'failed');
  return response.json();
}
