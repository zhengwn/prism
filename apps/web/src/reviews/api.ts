import { useEffect, useState } from 'react';
import type { ChangeList } from '@prism/contracts';
import { RequestError } from '@/documents/api';

export async function reviewRequest<T>(route: string, signal: AbortSignal, body?: object): Promise<T> {
  const response = await fetch('/api/v1/' + route, {
    cache: 'no-store', credentials: 'same-origin', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' },
      body: JSON.stringify(body) }),
  });
  if (response.status === 401) throw new RequestError('expired');
  if (!body && response.status === 409 && (await response.json()).error === 'cursor_changed') throw new RequestError('cursor_changed');
  if (!response.ok) throw new RequestError(response.status >= 500 ? 'unavailable' : 'changed');
  return response.json();
}

type Batch<T> = { items: T[]; next: string | null; authors?: ChangeList['authors'] };

export function useReviewList<T>(route: string, refresh: number, expired: () => void) {
  const [result, setResult] = useState<Batch<T> & { key: string }>();
  const [more, setMore] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<string>();
  const [restarted, setRestarted] = useState<string>();
  const key = [route, refresh, attempt].join(':');
  const batch = result?.key === key ? result : undefined;
  const failed = failure === key;
  const loading = !failed && (!batch || more);

  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    const url = route + (batch?.next ? '&after=' + encodeURIComponent(batch.next) : '');
    void reviewRequest<Batch<T>>(url, controller.signal).then(page => {
      if (controller.signal.aborted) return;
      setResult({ ...page, key, items: batch ? [...batch.items, ...page.items] : page.items });
      setRestarted(previous => !batch && previous === key ? key : undefined);
      setMore(false);
    }, reason => {
      if (controller.signal.aborted) return;
      if (batch?.next && reason instanceof RequestError && reason.reason === 'cursor_changed') {
        // Discard the stale rows and fetch the first page with the same filters.
        setResult(undefined);
        setMore(false);
        setRestarted(key);
        return;
      }
      if (reason instanceof RequestError && reason.reason === 'expired') expired();
      setFailure(key);
    });
    return () => controller.abort();
  }, [route, key, loading, batch, expired]);

  return {
    batch, authors: result?.authors ?? [], loading, failed, restarted: restarted === key, loadMore: () => setMore(true),
    reload: () => setAttempt(n => n + 1),
  };
}
