import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { RefreshCw, RotateCcw, Trash2, X } from 'lucide-react';
import type { TrashEntry, TrashPreview, TrashRequest } from '@prism/contracts';
import { agentLabel } from '@/agents/identity';
import { useLanguage } from '@/hooks/useLanguage';
import { apiFetch, requireSuccess } from '@/lib/request';
import { RequestError } from './api';
import type { Draft } from './Editor';
import { Metadata } from './Metadata';

type Action = Pick<TrashPreview, 'id' | 'operation'>;
type Session = { expired: () => void };

async function request<T>(path: string, signal: AbortSignal, input?: TrashRequest): Promise<T> {
  const response = await apiFetch('/' + path, { signal, body: input });
  await requireSuccess(response, RequestError);
  return response.json();
}

export function Trash({ expired, refresh, restore }: Session & { refresh: number; restore: (id: string) => void }) {
  const { t, language } = useLanguage();
  const [items, setItems] = useState<TrashEntry[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void request<{ items: TrashEntry[] }>('trash', controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setItems(result.items);
      setFailed(false);
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof RequestError && error.reason === 'expired') expired();
      setFailed(true);
    });
    return () => controller.abort();
  }, [expired, refresh, attempt]);

  return <>
    <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-3xl font-bold tracking-tight text-ink">{t('trash.title')}</h1>
      <button className="flex items-center gap-2 py-2 text-sm text-accent hover:underline" onClick={() => setAttempt(n => n + 1)}>
        <RefreshCw size={14} />{t('trash.reload')}
      </button>
    </div>
    <p className="mb-7 text-sm leading-6 text-muted">{t('trash.intro')}</p>
    {failed ? <p role="alert" className="mb-4 text-sm text-warning">{t('trash.load')}</p> :
      !items ? <p role="status" className="text-muted">{t('pages.loading')}</p> :
      !items.length && <div className="rounded-2xl border border-line bg-sidebar p-12 text-center text-muted">
        <Trash2 size={26} className="mx-auto mb-3" />{t('trash.empty')}
      </div>}
    <ul className="divide-y divide-line text-sm">
      {items?.map(item => <li key={item.id} className="flex flex-wrap items-center justify-between gap-4 py-5">
        <div className="min-w-0 flex-1">
          <p className="wrap-anywhere font-semibold text-ink"><bdi>{item.title}</bdi></p>
          <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs leading-5 text-muted">
            <time dateTime={new Date(item.deletedAt).toISOString()}>
              {new Date(item.deletedAt).toLocaleString(language === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'short' })}
            </time>
            <span>{t('history.version', { version: item.version })}</span>
            <span>{t('trash.count', { total: item.count })}</span>
            <bdi className="font-mono" title={item.id}>{item.id.slice(0, 8)}</bdi>
          </p>
        </div>
        <button className="flex items-center gap-1.5 rounded-lg border border-line px-3 py-2 hover:text-accent"
          aria-label={t('trash.restoreName', { title: item.title })} onClick={() => restore(item.id)}>
          <RotateCcw size={15} />{t('trash.restore')}
        </button>
      </li>)}
    </ul>
  </>;
}

export function RetainedDraft({ draft, discard }: { draft: Draft; discard: () => void }) {
  const { t } = useLanguage();
  return <section className="space-y-4 text-sm">
    <p className="leading-6 text-muted">{t('trash.retained')}</p>
    <h1 className="wrap-anywhere text-2xl font-semibold text-ink">{draft.title || t('pages.untitled')}</h1>
    <Metadata value={draft} />
    <textarea readOnly aria-label={t('pages.body')} value={draft.markdown} rows={12}
      className="w-full rounded-lg border border-line bg-sidebar p-4 font-mono leading-6" />
    <div className="flex flex-wrap items-center justify-between gap-4">
      <a href="#trash" className="text-accent hover:underline">{t('trash.check')}</a>
      <button className="text-warning hover:underline" onClick={discard}>{t('trash.discard')}</button>
    </div>
  </section>;
}

function Impact({ preview }: { preview: TrashPreview }) {
  const { t } = useLanguage();
  const removing = preview.operation === 'trash';
  return <>
    <h3 className="wrap-anywhere text-base font-semibold text-ink"><bdi>{preview.title}</bdi></h3>
    <p>{t(removing ? 'trash.removeSummary' : 'trash.restoreSummary', { total: preview.count })}</p>
    <div className="space-y-1 rounded-xl bg-sidebar p-4">
      <p className="font-medium text-ink">{t('trash.related', { files: preview.attachments, sources: preview.sources })}</p>
      <p className="text-xs leading-5 text-muted">{t('trash.preserved')}</p>
    </div>
    <div>
      <h3 className="font-semibold text-ink">{t(removing ? 'trash.lose' : 'trash.regain')}</h3>
      {preview.connections.length === 0 && <p className="mt-2 text-muted">{t('trash.noConnections')}</p>}
      <ul className="mt-1 divide-y divide-line">
        {preview.connections.map(item => <li key={item.agentId} className="flex flex-wrap justify-between gap-2 py-2">
          <bdi className="min-w-0 wrap-anywhere">{agentLabel(item.name, item.agentId)}</bdi>
          <span className="text-muted">{t('trash.count', { total: item.count })}</span>
        </li>)}
      </ul>
    </div>
    {!removing && <p className="text-xs leading-5 text-muted">{t('trash.access')}</p>}
  </>;
}

type DialogProps = Session & {
  action: Action;
  navigationGuardRef: RefObject<(() => boolean) | undefined>;
  drafts: Record<string, Draft>;
  close: () => void;
  saved: () => void;
  refresh: () => void;
};

export function TrashDialog({ action, drafts, expired, close, saved, refresh, navigationGuardRef }: DialogProps) {
  const { t } = useLanguage();
  const modal = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [preview, setPreview] = useState<TrashPreview>();
  const [problem, setProblem] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [retry, setRetry] = useState<TrashRequest>();
  const removing = action.operation === 'trash';
  const path = 'documents/' + encodeURIComponent(action.id) + '/trash';
  // An existing draft uses doc/<id>. A new page uses new/<parentId>.
  const ids = new Set(preview?.documentIds);
  const affected = removing ? Object.entries(drafts).filter(([key]) => ids.has(key.split('/')[1] ?? '')) : [];
  const blocked = affected.length > 0;

  const canLeave = useCallback(() => {
    if (pending.current || (retry && !window.confirm(t('trash.leave')))) return false;
    if (retry || problem === 'missing' || problem === 'parent_trashed') refresh();
    return true;
  }, [retry, problem, refresh, t]);

  useEffect(() => {
    navigationGuardRef.current = canLeave;
    return () => { navigationGuardRef.current = undefined; };
  }, [navigationGuardRef, canLeave]);

  useEffect(() => {
    if (!saving && !retry) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [saving, retry]);

  useEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => {
      pending.current?.abort();
      dialog.close();
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void request<TrashPreview>(path + '/preview?operation=' + action.operation, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      if (data.id !== action.id || data.operation !== action.operation || !data.documentIds.includes(action.id)) {
        throw new Error('Invalid trash preview');
      }
      setPreview(data);
    }).catch(error => {
      if (controller.signal.aborted) return;
      const reason = error instanceof RequestError ? error.reason : undefined;
      if (reason === 'expired') expired();
      setProblem(reason === 'parent_trashed' || reason === 'missing' ? reason : 'loadPreview');
    });
    return () => controller.abort();
  }, [path, action.id, action.operation, expired, attempt]);

  async function commit() {
    if (pending.current || !preview || blocked || (problem && !retry)) return;
    const { operation, treeVersion, baseVersion, sourceVersion, previewToken } = preview;
    const input = retry ?? { operation, treeVersion, baseVersion, sourceVersion, previewToken, requestId: crypto.randomUUID() };
    const controller = new AbortController();
    pending.current = controller;
    setSaving(true);
    setProblem(undefined);
    try {
      const result = await request<Action>(path, controller.signal, input);
      if (controller.signal.aborted) return;
      if (result.id !== action.id || result.operation !== operation) throw new Error('Invalid trash response');
      navigationGuardRef.current = undefined;
      saved();
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = error instanceof RequestError ? error.reason : undefined;
      if (reason === 'expired') expired();
      if (reason === 'stale_preview' || reason === 'request_reused' || reason === 'invalid'
          || reason === 'missing' || reason === 'parent_trashed') {
        setRetry(undefined);
        setProblem(reason);
      } else {
        setRetry(input);
        setProblem('unknown');
      }
    } finally {
      pending.current = null;
      setSaving(false);
    }
  }

  function cancel() {
    if (canLeave()) close();
  }

  const Icon = removing ? Trash2 : RotateCcw;
  return <dialog ref={modal} aria-labelledby="trash-dialog-title" onCancel={event => { event.preventDefault(); cancel(); }}
    className="m-auto w-[min(33rem,94vw)] rounded-2xl border border-line bg-paper text-sm text-body shadow-xl backdrop:bg-scrim">
    <div className="flex max-h-[90dvh] flex-col">
      <header className="flex items-center gap-3 border-b border-line px-5 py-3">
        <Icon size={18} className={removing ? 'text-warning' : 'text-accent'} />
        <h2 id="trash-dialog-title" className="flex-1 text-base font-semibold text-ink">
          {t(removing ? 'trash.remove' : 'trash.restoreTitle')}
        </h2>
        <button disabled={saving} className="rounded-lg p-2 hover:bg-sidebar" aria-label={t('trash.close')} onClick={cancel}>
          <X size={18} />
        </button>
      </header>
      <div className="min-h-0 space-y-4 overflow-auto p-5 leading-6">
        {preview && <Impact preview={preview} />}
        {blocked && <div role="alert" className="rounded-lg border border-line p-3 text-warning">
          <p>{t('trash.blocked')}</p>
          {affected.map(([key, draft]) => <a key={key} className="block wrap-anywhere py-1 text-accent underline"
            href={'#' + key} onClick={close}>{draft.title || t('pages.untitled')}</a>)}
        </div>}
        {problem ? <p role="alert" className="text-warning">{t('trash.' + problem)}</p> :
          !preview && <p role="status" className="text-muted">{t('pages.loading')}</p>}
      </div>
      <footer className="flex flex-wrap items-center justify-end gap-4 border-t border-line px-5 py-4">
        <button disabled={saving} className="py-2 text-muted" onClick={cancel}>{t('pages.cancel')}</button>
        {problem && !retry ? problem !== 'parent_trashed' && problem !== 'missing' &&
          <button className="primary" onClick={() => {
            setPreview(undefined);
            setProblem(undefined);
            setAttempt(n => n + 1);
          }}>{t('trash.review')}</button> :
          <button className={'primary ' + (removing ? 'bg-warning' : '')} disabled={!preview || saving || blocked} onClick={commit}>
            {t(saving ? 'pages.saving' : retry ? 'trash.retry' : removing ? 'trash.confirm' : 'trash.confirmRestore')}
          </button>}
      </footer>
    </div>
  </dialog>;
}
