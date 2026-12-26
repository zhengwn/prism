import { useCallback, useEffect, useRef, useState } from 'react';
import type { AuthAction, Session } from '@prism/contracts';
import { sessionRequest } from '@/lib/api';

export function useSession() {
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = useRef<AbortController | null>(null);

  const run = useCallback(async (action: AuthAction | 'logout' | 'session', input: object = {}) => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setBusy(action !== 'session');
    setError('');
    const result = await sessionRequest(action, input, controller.signal).catch(() => 'unavailable');
    if (controller.signal.aborted) return;
    current.current = null;
    setBusy(false);
    if (typeof result !== 'string') setSession(result);
    else {
      // A failed background refresh must not unmount an editor with unsaved text.
      // A confirmed sign-out or the absolute deadline still clears the workspace.
      setError(action === 'logout' ? 'logoutFailed' : result);
    }
  }, []);

  useEffect(() => {
    void run('session');
    return () => current.current?.abort();
  }, [run]);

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
