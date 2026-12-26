import { useEffect, useState } from 'react';
import { SourceError } from './api';

export function useSourceData<T>(load: (signal: AbortSignal) => Promise<T>, expired: () => void) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<'missing' | 'loadFailed'>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result);
    }, reason => {
      if (controller.signal.aborted) return;
      if (reason instanceof SourceError && reason.reason === 'expired') expired();
      setError(reason instanceof SourceError && reason.reason === 'missing' ? 'missing' : 'loadFailed');
    });
    return () => controller.abort();
  }, [load, attempt, expired]);
  function retry() {
    setError(undefined);
    setData(undefined);
    setAttempt(n => n + 1);
  }
  return { data, error, retry };
}

export function writeProblem(error: unknown, expired: () => void) {
  const reason = error instanceof SourceError ? error.reason : undefined;
  if (reason === 'expired') expired();
  if (reason === 'conflict' || reason === 'stale_preview') return 'conflict';
  if (reason === 'too_large') return 'tooLarge';
  if (reason === 'missing' || reason === 'invalid' || reason === 'duplicate' || reason === 'limited') return reason;
  if (reason === 'request_reused') return 'reused';
  return 'unknown';
}
