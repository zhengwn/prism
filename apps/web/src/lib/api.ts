import { isHealth, type Health } from '@prism/contracts';

export async function getHealth(signal: AbortSignal): Promise<Health> {
  const response = await fetch('/health', { signal, cache: 'no-store' });
  const data: unknown = await response.json();
  if (!isHealth(data) || (response.ok !== (data.status === 'ok'))) {
    throw new Error('unexpected_health_response');
  }
  return data;
}
