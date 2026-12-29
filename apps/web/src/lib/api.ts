import { isHealth, isSession, type Health, type Session, type AuthAction } from '@prism/contracts';

export async function getHealth(signal: AbortSignal): Promise<Health> {
  const response = await fetch('/health', { signal, cache: 'no-store' });
  const data: unknown = await response.json();
  if (!isHealth(data) || (response.ok !== (data.status === 'ok'))) {
    throw new Error('unexpected_health_response');
  }
  return data;
}

export async function sessionRequest(
  action: AuthAction | 'session' | 'logout', input: object, signal: AbortSignal,
): Promise<Session | string> {
  const options = action === 'session' ? { headers: { 'X-Prism-Request': 'web' } } : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' },
    body: JSON.stringify(input),
  };
  const response = await fetch('/api/v1/auth/' + action, {
    ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    cache: 'no-store', credentials: 'same-origin', redirect: 'error',
  });
  if (response.status === 429) return 'limited';
  if (response.status === 401) return action === 'login' ? 'denied' : 'badCode';
  if (response.status === 400) return 'invalid';
  if (response.status === 403) return 'forbidden';
  const data: unknown = await response.json();
  if (!response.ok || !isSession(data)) return 'unavailable';
  return data;
}
