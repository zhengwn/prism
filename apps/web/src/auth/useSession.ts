import { useCallback, useEffect, useRef, useState } from 'react';
import type { AuthAction, Session } from '@prism/contracts';
import { sessionRequest } from '@/lib/api';

export function useSession() {
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = useRef<AbortController | null>(null);

  const request = useCallback((action: AuthAction | 'logout' | 'session', input: object = {}) => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    return sessionRequest(action, input, controller.signal)
      .catch(() => 'unavailable')
      .then(result => {
        if (controller.signal.aborted) return;
        current.current = null;
        setBusy(false);
        // Keep unsaved drafts mounted on a transient background refresh failure.
        if (typeof result === 'string') setError(action === 'logout' ? 'logoutFailed' : result);
        else setSession(result);
      });
  }, []);

  const run = useCallback((action: AuthAction | 'logout' | 'session', input?: object) => {
    setBusy(action !== 'session');
    setError('');
    return request(action, input);
  }, [request]);

  useEffect(() => {
    void request('session');
    return () => current.current?.abort();
  }, [request]);

  useEffect(() => {
    if (session?.state !== 'authenticated') return;
    const refresh = () => {
      if (!current.current && !document.hidden) void run('session');
    };
    const expiry = window.setTimeout(() => {
      setSession({ state: 'anonymous' });
      if (!current.current) void run('session');
    }, session.remainingMs);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearTimeout(expiry);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [run, session]);

  return { session, error, busy, run, setError };
}
