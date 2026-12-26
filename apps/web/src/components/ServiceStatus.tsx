import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useLanguage } from '@/hooks/useLanguage';
import { getHealth } from '@/lib/api';

export function ServiceStatus() {
  const { t } = useLanguage();
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<'offline' | 'checking' | 'unavailable' | null>(null);
  useEffect(() => {
    let pending: AbortController | undefined;
    function check() {
      if (document.hidden) return;
      pending?.abort();
      const controller = new AbortController();
      pending = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
      void getHealth(signal).then(
        result => { if (!controller.signal.aborted) setState(result.status === 'ok' ? null : 'unavailable'); },
        () => { if (!controller.signal.aborted) setState('offline'); },
      );
    }
    check();
    const timer = window.setInterval(check, 30_000);
    document.addEventListener('visibilitychange', check);
    return () => {
      pending?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [attempt]);
  if (!state) return null;
  return (
    <div className="flex items-center gap-2 text-xs text-warning">
      <span role="status">{t('health.' + state)}</span>
      <button type="button" aria-label={t('health.retry')} onClick={() => {
        setState('checking');
        setAttempt(n => n + 1);
      }}
        className="rounded-md p-2 hover:bg-selected hover:text-accent" disabled={state === 'checking'}>
        <RefreshCw size={14} />
      </button>
    </div>
  );
}
