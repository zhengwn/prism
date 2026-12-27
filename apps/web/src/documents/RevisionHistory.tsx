import { useEffect, useState } from 'react';
import { ArrowLeft, Check, ChevronDown, Copy, GitCompareArrows, History, RotateCcw } from 'lucide-react';
import {
  restoreReasonLimit, type HistoricalPage, type LibraryPage, type RestoreRevision, type RevisionList,
} from '@prism/contracts';
import { agentLabel } from '@/agents/identity';
import { useLanguage } from '@/hooks/useLanguage';
import { listRevisions, readRevision, RequestError, restoreRevision } from './api';
import { Metadata } from './Metadata';
import { EvidenceHistory } from './Evidence';
import { References } from './References';
import { RevisionDiff } from './RevisionDiff';
import { RevisionInfo } from './RevisionInfo';

type Props = {
  anchorId: string | undefined;
  current: LibraryPage;
  version: number;
  username: string;
  hasDraft: boolean;
  expired: () => void;
  restored: (result: LibraryPage) => void;
  refresh: () => void;
};

const link = (id: string, version: number) => '#doc/' + id + '/revisions/' + version;

// Confirmation may be added by another tab without creating a new revision.
function confirmed(entry: Pick<LibraryPage, 'version' | 'confirmedAt'>, current: LibraryPage) {
  return entry.confirmedAt !== undefined || (current.version === entry.version && current.confirmedAt !== undefined);
}

function Timeline({ current, version, expired, username }: Props) {
  const { t, language } = useLanguage();
  const [list, setList] = useState<RevisionList>();
  const [before, setBefore] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void listRevisions(current.id, before, controller.signal).then(batch => {
      if (controller.signal.aborted) return;
      setList(prev => prev && before ? { ...batch, items: [...prev.items, ...batch.items] } : batch);
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof RequestError && error.reason === 'expired') expired();
      setFailed(true);
    });
    return () => controller.abort();
  }, [current.id, before, expired, retry]);

  return (
    <section id="revision-list" tabIndex={-1} aria-label={t('history.title')}
      className="min-w-0 scroll-mt-6 text-sm xl:sticky xl:top-8 xl:max-h-[85vh] xl:overflow-auto">
      <h2 className="mb-3 flex items-center gap-2 px-3 font-semibold text-ink">
        <History size={16} />{t('history.title')}
      </h2>
      <ol className="space-y-1">
        {list?.items.map(entry => (
          <li key={entry.version}>
            <a className="block rounded-xl border border-transparent px-3 py-3 hover:bg-sidebar aria-[current=page]:border-line aria-[current=page]:bg-selected"
              href={link(current.id, entry.version)} aria-current={version === entry.version ? 'page' : undefined}
              aria-label={t('history.view', { version: entry.version })}>
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-accent">
                {t('history.version', { version: entry.version })}
                {entry.version === list.currentVersion && <span>{t('history.current')}</span>}
                {confirmed(entry, current) && <span>{t('changes.confirmed')}</span>}
                {entry.restoredFrom && <span>{t('history.from', { version: entry.restoredFrom })}</span>}
              </div>
              <p className="my-1 truncate font-medium text-ink">{entry.title}</p>
              <p className="wrap-anywhere text-xs leading-5 text-muted">
                {entry.agentName ? t('agents.author', { name: agentLabel(entry.agentName, entry.authorId) }) : username}
                {' · '}{new Date(entry.updatedAt).toLocaleString(language === 'zh' ? 'zh-CN' : 'en', {
                  dateStyle: 'short', timeStyle: 'short',
                })}
              </p>
            </a>
          </li>
        ))}
      </ol>
      {failed ? <button className="p-3 text-warning" onClick={() => {
        setFailed(false);
        setRetry(n => n + 1);
      }}>{t('pages.retry')}</button> : !list || before === list.next && before !== null ?
        <p role="status" className="p-3 text-muted">{t('pages.loading')}</p> : list.next && (
          <button className="flex items-center gap-1 p-3 text-accent" onClick={() => setBefore(list.next)}>
            <ChevronDown size={15} />{t('history.older')}
          </button>
        )}
    </section>
  );
}

// The parent keys this reader by version so a failed request never shows another revision.
function Snapshot({ id, version, head, expired, children }: {
  id: string; version: number; head?: number; expired: () => void; children: (page: HistoricalPage) => React.ReactNode;
}) {
  const { t } = useLanguage();
  const [page, setPage] = useState<HistoricalPage>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!version) return;
    const controller = new AbortController();
    void readRevision(id, version, controller.signal).then(result => {
      if (!controller.signal.aborted) {
        setPage(result);
        setError('');
      }
    }, reason => {
      if (controller.signal.aborted) return;
      if (reason instanceof RequestError && reason.reason === 'expired') expired();
      setError(reason instanceof RequestError && reason.reason === 'missing' ? 'history.missing' : 'pages.loadFailed');
    });
    return () => controller.abort();
  }, [id, version, head, expired, attempt]);
  if (!version || error === 'history.missing') return <p role="alert" className="text-sm text-warning">{t('history.missing')}</p>;
  return <>
    {error && <div role="alert" className="text-sm text-warning">
      <p>{t(page ? 'pages.refreshFailed' : error)}</p>
      <button className="mt-3 text-accent" onClick={() => {
        setError('');
        setAttempt(n => n + 1);
      }}>{t('auth.retry')}</button>
    </div>}
    {page ? children(page) : !error && <p role="status">{t('pages.loading')}</p>}
  </>;
}

function Compare({ source, current, expired, username }: Props & { source: HistoricalPage }) {
  const { t } = useLanguage();
  const head = Math.max(source.currentVersion, current.version);
  const [target, setTarget] = useState(source.version === head ? head - 1 : head);
  return <>
    <form className="mb-5 flex flex-wrap items-center gap-3 text-sm" onSubmit={event => {
      event.preventDefault();
      setTarget(Number(new FormData(event.currentTarget).get('target')));
    }}>
      <label className="flex items-center gap-2">{t('history.compareNumber')}
        <input className="w-24 rounded-md border border-line bg-paper px-2 py-1.5 text-ink"
          type="number" min={1} max={head} required name="target" defaultValue={target} />
      </label>
      <button type="submit" className="primary">{t('history.showDiff')}</button>
    </form>
    {target === source.version ? <p role="alert" className="text-sm text-warning">{t('history.same')}</p> :
      <Snapshot key={target} id={source.id} version={target} expired={expired}>
        {other => <>
          <p className="mb-4 wrap-anywhere text-xs text-muted"><RevisionInfo page={other} username={username} /></p>
          <RevisionDiff expired={expired} before={source} after={other} />
        </>}
      </Snapshot>}
  </>;
}

function Restore({ source, current, expired, restored, refresh, cancel }: Props & {
  source: HistoricalPage; cancel: () => void;
}) {
  const { t } = useLanguage();
  const [base, setBase] = useState(current);
  const [newer, setNewer] = useState<LibraryPage>();
  const [reason, setReason] = useState('');
  const [retry, setRetry] = useState<RestoreRevision>();
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const latest = newer && newer.version > current.version ? newer : current;
  const changed = latest.version !== base.version || source.currentVersion > base.version;

  async function submit() {
    if (busy || (!retry && changed)) return;
    const input = retry ?? {
      sourceVersion: source.version, requestId: crypto.randomUUID(), baseVersion: base.version, reason,
    };
    setBusy(true);
    setInvalid(false);
    try {
      restored(await restoreRevision(source.id, input));
    } catch (error) {
      if (error instanceof RequestError && error.latest) {
        setNewer(error.latest);
        setRetry(undefined);
        refresh();
      } else if (error instanceof RequestError && error.reason === 'expired') expired();
      else if (error instanceof RequestError && error.reason === 'invalid') setInvalid(true);
      else setRetry(input);
    } finally {
      setBusy(false);
    }
  }

  return <>
    <section className="mb-6 rounded-xl border border-line bg-sidebar p-4 text-sm">
      <h2 className="font-semibold text-ink">{t('history.review', { from: source.version, to: base.version + 1 })}</h2>
      <p className="mt-1 leading-6 text-muted">{t('history.restoreHint', { version: base.version })}</p>
      <label className="mt-4 block font-medium">{t('history.reason')}
        <input className="mt-1.5 w-full rounded-lg border border-line bg-paper px-3 py-2 font-normal text-ink"
          value={reason} maxLength={restoreReasonLimit} disabled={busy || Boolean(retry)}
          onChange={event => setReason(event.target.value)} />
      </label>
      {retry ? <p role="alert" className="mt-3 text-warning">{t('history.unknown')}</p> :
        changed ? <p role="alert" className="mt-3 text-warning">{t('history.changed', {
          version: Math.max(latest.version, source.currentVersion),
        })}</p> : invalid && <p role="alert" className="mt-3 text-warning">{t('history.invalid')}</p>}
      <div className="mt-4 flex flex-wrap items-center justify-end gap-4">
        <button disabled={busy} className="text-muted" onClick={cancel}>{t('pages.cancel')}</button>
        {changed && !retry ? <button className="primary" onClick={() => {
          if (latest.version < source.currentVersion) refresh();
          else setBase(latest);
        }}>{t('history.recheck')}</button> :
          <button className="primary disabled:opacity-50" disabled={busy} onClick={submit}>
            {t(busy ? 'pages.saving' : retry ? 'history.retry' : 'history.confirm')}
          </button>}
      </div>
    </section>
    <RevisionDiff expired={expired} before={base} after={source} />
  </>;
}

function Revision({ source, ...props }: Props & { source: HistoricalPage }) {
  const { t } = useLanguage();
  const [mode, setMode] = useState<'preview' | 'source' | 'compare' | 'restore'>('preview');
  const [copy, setCopy] = useState<'copied' | 'copiedPath' | 'manual' | 'manualPath'>();
  const current = Math.max(source.currentVersion, props.current.version);
  const older = source.version < current;
  const path = link(source.id, source.version);
  const anchor = (source.readingOrigin ?? location.origin) + '/' + path;
  const version = source.version;
  async function copyLink(internal: boolean) {
    try {
      await navigator.clipboard.writeText(internal ? path : anchor);
      setCopy(internal ? 'copiedPath' : 'copied');
    } catch {
      setCopy(internal ? 'manualPath' : 'manual');
    }
  }
  useEffect(() => {
    document.title = t('history.documentTitle', { title: source.title, version }) + ' · Prism';
  }, [t, source.title, version]);
  return <>
    <div className="mb-4 flex flex-wrap items-center gap-3 text-xs">
      <span className="rounded-md bg-selected px-2 py-1 font-semibold text-accent">{t('history.version', { version })}</span>
      {older ? <a className="text-accent hover:underline" href={'#doc/' + source.id}>
        {t('history.newer', { version: current })}
      </a> : <span className="text-muted">{t('history.current')}</span>}
      <button className="ml-auto flex items-center gap-1 text-accent" onClick={() => void copyLink(false)}>
        {copy === 'copied' ? <Check size={14} /> : <Copy size={14} />}{t(copy === 'copied' ? 'history.copied' : 'history.copy')}
      </button>
      <button className="flex items-center gap-1 text-accent" onClick={() => void copyLink(true)}>
        {copy === 'copiedPath' ? <Check size={14} /> : <Copy size={14} />}
        {t(copy === 'copiedPath' ? 'history.copiedPath' : 'history.copyPath')}
      </button>
    </div>
    {(copy === 'manual' || copy === 'manualPath') && <input className="mb-4 w-full rounded-lg border border-line bg-paper p-2 text-xs"
      readOnly value={copy === 'manualPath' ? path : anchor} aria-label={t(copy === 'manualPath' ? 'history.copyPath' : 'history.copy')}
      onFocus={e => e.target.select()} />}
    <h1 className="wrap-anywhere text-3xl font-bold leading-tight tracking-tight text-ink">{source.title}</h1>
    <p className="mt-2 wrap-anywhere text-xs leading-6 text-muted"><RevisionInfo page={source} username={props.username} /></p>
    <p className="text-xs leading-6 text-muted">{t(confirmed(source, props.current) ? 'changes.confirmed' : 'changes.unconfirmed')}</p>
    <Metadata value={source} />
    {(mode === 'preview' || mode === 'source') && <EvidenceHistory page={source} expired={props.expired} />}
    {source.restoredFrom && <p className="mt-2 wrap-anywhere text-sm">
      <a className="text-accent hover:underline" href={link(source.id, source.restoredFrom)}>
        {t('history.from', { version: source.restoredFrom })}
      </a>
      {source.restoreReason && <span className="ml-2">{source.restoreReason}</span>}
    </p>}
    {mode !== 'restore' && <div className="my-6 flex flex-wrap items-center gap-x-5 gap-y-2 border-y border-line py-3 text-sm">
      <button className="text-muted hover:text-accent" onClick={() => setMode(mode === 'source' ? 'preview' : 'source')}>
        {t(mode === 'source' ? 'pages.preview' : 'pages.source')}
      </button>
      {current > 1 && <button className="flex items-center gap-1.5 text-accent" aria-pressed={mode === 'compare'}
        onClick={() => setMode(mode === 'compare' ? 'preview' : 'compare')}>
        <GitCompareArrows size={15} />{t(mode === 'compare' ? 'history.closeDiff' : 'history.compare')}
      </button>}
      {older && <button disabled={props.hasDraft} onClick={() => setMode('restore')}
        className="ml-auto flex items-center gap-1.5 font-medium text-accent disabled:opacity-50">
        <RotateCcw size={15} />{t('history.restore')}
      </button>}
    </div>}
    {props.hasDraft && <p className="mb-4 text-sm text-warning">{t('history.draft')}</p>}
    {mode === 'restore' ? <div className="mt-5"><Restore {...props} source={source} cancel={() => setMode('preview')} /></div>
      : mode === 'compare' ? <Compare {...props} source={source} />
      : mode === 'source' ? <pre className="overflow-auto font-mono text-sm leading-7 whitespace-pre-wrap wrap-anywhere">{source.markdown}</pre>
      : <References page={source} anchorId={props.anchorId} historical expired={props.expired} />}
  </>;
}

export function RevisionHistory(props: Props) {
  const { t } = useLanguage();
  const { current, version, expired } = props;
  return <>
    <header className="mb-6 flex flex-wrap items-center justify-between gap-3 text-sm text-accent">
      <a href={'#doc/' + current.id} className="inline-flex items-center gap-2 hover:underline">
        <ArrowLeft size={15} />{t('history.back')}
      </a>
      <button className="flex items-center gap-1.5 hover:underline xl:hidden" aria-controls="revision-list" onClick={() => {
        const list = document.getElementById('revision-list');
        list?.focus();
        list?.scrollIntoView();
      }}><History size={15} />{t('history.title')}</button>
    </header>
    <div className="grid min-w-0 items-start gap-9 xl:grid-cols-[minmax(0,1fr)_16rem]">
      <div className="min-w-0">
        {/* Recheck confirmation when this revision leaves the head, without resetting an open restore or comparison. */}
        <Snapshot key={version} id={current.id} version={version} head={current.version} expired={expired}>
          {source => <Revision key={props.anchorId ?? null} {...props} source={source} />}
        </Snapshot>
      </div>
      <Timeline key={current.version} {...props} />
    </div>
  </>;
}
