import { useEffect, useState } from 'react';

type Batch<T> = { items: T[]; next: string | null };
type Fetch<T> = (after: string | null, signal: AbortSignal) => Promise<Batch<T>>;

// A new filter, selection or history record mounts a new list.
export function useList<T>(fetchBatch: Fetch<T>, expired: () => void) {
  const [data, setData] = useState<Batch<T>>();
  const [after, setAfter] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    void fetchBatch(after, controller.signal).then(batch => {
      if (controller.signal.aborted) return;
      setData(old => old && after ? { items: [...old.items, ...batch.items], next: batch.next } : batch);
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof Error && error.message === 'expired') expired();
      setFailed(true);
    });
    return () => controller.abort();
  }, [fetchBatch, after, attempt, expired]);
  return {
    items: data?.items,
    busy: !data || (after !== null && data.next === after),
    failed,
    retry: () => { setFailed(false); setAttempt(n => n + 1); },
    more: data?.next ? () => setAfter(data.next) : null,
  };
}

export function useItem<T>(load: (signal: AbortSignal) => Promise<T>, expired: () => void) {
  const [data, setData] = useState<T>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).then(item => {
      if (!controller.signal.aborted) setData(item);
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof Error && error.message === 'expired') expired();
      setFailed(true);
    });
    return () => controller.abort();
  }, [load, attempt, expired]);
  return { data, failed, retry: () => { setFailed(false); setAttempt(n => n + 1); } };
}
