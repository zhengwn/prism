export async function request<T>(path: string, signal: AbortSignal, body?: object): Promise<T> {
  const response = await fetch('/api/v1' + path, {
    cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    ...(body && {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' },
      body: JSON.stringify(body),
    }),
  });
  if (!response.ok) throw new Error(response.status === 401 ? 'expired' : 'failed');
  return response.json();
}
