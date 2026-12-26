import { useEffect, useState } from 'react';
import { FileDown, RefreshCw } from 'lucide-react';
import type { ExportStatus as Status } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';

function valid(value: unknown): value is Status {
  if (!value || typeof value !== 'object') return false;
  const { state, generation, completedGeneration, completedAt, files } = value as Partial<Status>;
  const count = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  return typeof state === 'string' && ['disabled', 'pending', 'running', 'current', 'conflict', 'failed'].includes(state)
    && count(generation) && count(files) && (completedGeneration === null || count(completedGeneration))
    && (completedAt === null || (typeof completedAt === 'number' && Number.isFinite(new Date(completedAt).getTime())));
}

export function ExportStatus() {
  const { t, language } = useLanguage();
  const [status, setStatus] = useState<Status>();
  const [stale, setStale] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let pending = false;
    async function check() {
      if (pending || document.hidden) return;
      pending = true;
      window.clearTimeout(timer);
      let delay = 15_000;
      try {
        const response = await fetch('/api/v1/exports', {
          cache: 'no-store', credentials: 'same-origin', redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]),
        });
        if (controller.signal.aborted) return;
        if (response.status === 401) {
          setStatus(undefined);
          return;
        }
        if (!response.ok) throw new Error();
        const data: unknown = await response.json();
        if (controller.signal.aborted) return;
        if (!valid(data)) throw new Error();
        setStatus(data);
        setStale(false);
        if (data.state === 'disabled') return;
        if (data.state === 'pending' || data.state === 'running') delay = 2000;
      } catch {
        if (controller.signal.aborted) return;
        setStale(true);
      } finally {
        pending = false;
        if (!controller.signal.aborted) setBusy(false);
      }
      timer = window.setTimeout(check, delay);
    }
    void check();
    document.addEventListener('visibilitychange', check);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [refresh]);

  if (!status || status.state === 'disabled') return null;
  const { state, generation, completedGeneration, completedAt, files } = status;
  const blocked = state === 'conflict' || state === 'failed';
  const date = completedAt === null ? null : new Date(completedAt);
  return (
    <section aria-label={t('exportStatus.title')} className="mt-2 border-t border-line pt-2 text-xs leading-5 text-muted">
      <div className="flex items-center gap-1.5">
        <FileDown size={14} className="shrink-0" aria-hidden />
        <h2 className="font-medium text-ink">{t('exportStatus.title')}</h2>
        <button type="button" className="ml-auto rounded-md p-2 hover:bg-selected hover:text-accent disabled:opacity-60"
          aria-label={t('exportStatus.refresh')} title={t('exportStatus.refresh')} disabled={busy}
          onClick={() => { setBusy(true); setRefresh(n => n + 1); }}>
          <RefreshCw size={14} className={busy ? 'motion-safe:animate-spin' : ''} aria-hidden />
        </button>
      </div>
      <div role="status" className="wrap-anywhere">
        <p className={blocked ? 'font-medium text-warning' : 'text-ink'}>
          {t('exportStatus.' + state)} · {t('exportStatus.target', { generation })}
        </p>
        <p>{completedGeneration === null ? t('exportStatus.first', { files }) :
          t('exportStatus.completed', { version: completedGeneration, files })}</p>
        {date && <time dateTime={date.toISOString()}>
          {date.toLocaleString(language === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'short' })}
        </time>}
        {blocked && <p className="mt-1 text-ink">{t('exportStatus.' + state + 'Help')}</p>}
        {stale && <p className="mt-1 text-warning">{t('exportStatus.stale')}</p>}
      </div>
    </section>
  );
}
