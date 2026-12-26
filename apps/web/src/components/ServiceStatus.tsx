import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { Health } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { getHealth } from '@/lib/api';

export function ServiceStatus() {
  const { t } = useLanguage();
  const [attempt, setAttempt] = useState(0);
  const [health, setHealth] = useState<Health | 'offline' | 'checking'>('checking');
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
    void getHealth(signal).then(
      result => { if (!controller.signal.aborted) setHealth(result); },
      () => { if (!controller.signal.aborted) setHealth('offline'); },
    );
    return () => controller.abort();
  }, [attempt]);
  const state = typeof health === 'string' ? health : health.status;
  return (
    <div className="flex items-center gap-2 text-xs text-muted">
      <span className={`h-2 w-2 rounded-full ${state === 'ok' ? 'bg-ready' : state === 'checking' ? 'bg-muted' : 'bg-warning'}`} />
      <span role="status">{t('health.' + state)}{typeof health !== 'string' && ' · ' + health.version}</span>
      <button type="button" aria-label={t('health.retry')} onClick={() => {
        setHealth('checking');
        setAttempt(n => n + 1);
      }}
        className="rounded-md p-2 hover:bg-selected hover:text-accent" disabled={state === 'checking'}>
        <RefreshCw size={14} />
      </button>
    </div>
  );
}
