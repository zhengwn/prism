import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft, ArrowUpRight, BookOpen, ExternalLink, FileText, History, Library, Link2,
  LockKeyhole, Paperclip, Plus, Search,
} from 'lucide-react';
import { snapshotPath, sourceLimits, type SourceList, type SourceSummary, type SourceView } from '@prism/contracts';
import { agentLabel } from '@/agents/identity';
import { useLanguage } from '@/hooks/useLanguage';
import { RelatedLink } from '@/search/RelatedLink';
import { listSources, readSource, SourceError } from './api';
import { Attachments } from './Attachments';
import { SourceAccess } from './SourceAccess';
import { SourceEditor, type SourceFormState } from './SourceEditor';
import { useSourceData } from './useSourceData';

type Props = { route: string; expired: () => void; onDirty: (dirty: SourceFormState) => void };
type Session = Pick<Props, 'expired'>;

function Collected({ source }: { source: SourceSummary }) {
  const { t, language } = useLanguage();
  const when = new Date(source.collectedAt);
  return <time className="wrap-anywhere text-xs leading-5 text-muted" dateTime={when.toISOString()}>
    {t('sources.collected', {
      by: source.agentName ? t('agents.author', { name: agentLabel(source.agentName, source.collectorId) }) : t('sources.owner'),
      time: when.toLocaleString(language === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium', timeStyle: 'short' }),
    })}
  </time>;
}

function Results({ query, expired }: Session & { query: string }) {
  const { t } = useLanguage();
  const [list, setList] = useState<SourceList>();
  const [after, setAfter] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (failed) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void listSources(query, after, controller.signal).then(batch => {
        if (controller.signal.aborted) return;
        setList(old => old && after ? { items: [...old.items, ...batch.items], next: batch.next } : batch);
      }, error => {
        if (controller.signal.aborted) return;
        if (error instanceof SourceError && error.reason === 'expired') expired();
        setFailed(true);
      });
    }, query && !after ? 180 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [after, expired, failed, query]);

  if (list?.items.length === 0) return <div className="rounded-2xl border border-line bg-sidebar px-6 py-12 text-center">
    <Library size={28} className="mx-auto mb-4 text-accent" />
    <h2 className="font-semibold text-ink">{t(query ? 'sources.noMatches' : 'sources.empty')}</h2>
    <p className="mt-2 text-sm leading-6 text-muted">{t(query ? 'sources.trySearch' : 'sources.private')}</p>
  </div>;
  return <>
    <ul className="divide-y divide-line">
      {list?.items.map(item => <li key={item.id}>
        <a href={'#source/' + item.id} className="flex items-start gap-3 rounded-lg px-2 py-4 hover:bg-sidebar">
          {item.hasText ? <FileText size={17} className="mt-1 shrink-0 text-muted" /> :
            <Link2 size={17} className="mt-1 shrink-0 text-muted" />}
          <div className="min-w-0 flex-1">
            <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <bdi className="wrap-anywhere font-medium text-ink">{item.title}</bdi>
              <span className="text-xs text-accent">{t('sources.snapshot', { version: item.version })}</span>
            </div>
            <p className="truncate text-sm text-muted">{[item.author, item.published, item.url].filter(Boolean).join(' · ')}</p>
            <Collected source={item} />
          </div>
          <ArrowUpRight size={15} className="mt-1 shrink-0 text-muted" />
        </a>
      </li>)}
    </ul>
    {failed ? <button className="py-3 text-sm text-warning" onClick={() => setFailed(false)}>{t('pages.retry')}</button> :
      !list || (after && list.next === after) ? <p role="status" className="text-sm text-muted">{t('pages.loading')}</p> :
      list.next && <button className="py-3 text-sm text-accent" onClick={() => setAfter(list.next)}>{t('pages.more')}</button>}
  </>;
}

function Catalog({ expired }: Session) {
  const { t } = useLanguage();
  const [query, setQuery] = useState('');
  return <>
    <div className="mb-7 flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-3xl font-bold tracking-tight text-ink">{t('sources.library')}</h1>
      <a className="primary" href="#sources/new"><Plus size={16} />{t('sources.new')}</a>
    </div>
    <div className="mb-6 flex items-center gap-2 rounded-xl border border-line px-3 py-2.5 text-sm focus-within:border-accent">
      <Search size={17} className="shrink-0 text-muted" />
      <input type="search" className="min-w-0 flex-1 bg-transparent text-ink outline-hidden"
        aria-label={t('sources.search')} placeholder={t('sources.find')} value={query} maxLength={sourceLimits.title}
        onChange={event => setQuery(event.target.value)} />
    </div>
    <Results key={query.trim()} query={query.trim()} expired={expired} />
  </>;
}

function Snapshots({ source, pinned }: { source: SourceView; pinned: boolean }) {
  const { t } = useLanguage();
  const [count, setCount] = useState(12);
  return <nav aria-label={t('sources.history')} className="mt-9 border-t border-line pt-5 text-sm">
    <h2 className="mb-3 flex items-center gap-2 font-semibold text-ink"><History size={16} />{t('sources.history')}</h2>
    <div className="flex flex-wrap items-center gap-2">
      {Array.from({ length: Math.min(count, source.currentVersion) }, (_, i) => {
        const version = source.currentVersion - i;
        return <a key={version} href={snapshotPath(source.id, version)}
          aria-label={t('sources.view', { version })} aria-current={pinned && version === source.version ? 'page' : undefined}
          className="rounded-lg border border-line px-3 py-1.5 text-xs hover:bg-sidebar aria-[current=page]:bg-selected aria-[current=page]:text-accent">
          {t('sources.snapshot', { version })}
        </a>;
      })}
      {count < source.currentVersion && <button className="px-2 py-1 text-accent"
        onClick={() => setCount(n => n + 12)}>{t('sources.older')}</button>}
    </div>
  </nav>;
}

function Details({ id, version, expired }: Session & { id: string; version?: number | undefined }) {
  const { t } = useLanguage();
  const load = useCallback((signal: AbortSignal) => readSource(id, version, signal), [id, version]);
  const { data: source, error, retry } = useSourceData(load, expired);
  const [manage, setManage] = useState(false);
  if (error) return <p role="alert" className="text-warning">{t('sources.' + error)}{' '}
    <button className="underline" onClick={retry}>{t('auth.retry')}</button>
  </p>;
  if (!source) return <p role="status" className="text-muted">{t('pages.loading')}</p>;
  return <>
    <div className="mb-6 flex flex-wrap items-center gap-4 text-sm">
      <span className="mr-auto rounded-md bg-selected px-2 py-1 text-xs font-medium text-accent">
        {t(version ? 'sources.pinned' : 'sources.latest', { version: source.version })}
      </span>
      {version ? <a className="text-accent hover:underline" href={'#source/' + id}>
        {t('sources.openLatest', { version: source.currentVersion })}
      </a> : <>
        <RelatedLink kind="source" id={id} />
        <button className="inline-flex items-center gap-1.5 text-muted hover:text-accent" onClick={() => setManage(true)}>
          <LockKeyhole size={15} />{t('sources.permissions')}
        </button>
        <a className="primary" href={'#source/' + id + '/new'}><Plus size={16} />{t('sources.append')}</a>
      </>}
    </div>
    <h1 className="wrap-anywhere text-3xl font-bold leading-tight tracking-tight text-ink"><bdi>{source.title}</bdi></h1>
    <div className="mb-7 mt-2"><Collected source={source} /></div>
    <dl className="mb-8 grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 rounded-xl bg-sidebar p-4 text-sm leading-6">
      <dt className="text-muted">{t('sources.author')}</dt><dd className="wrap-anywhere"><bdi>{source.author || t('sources.unspecified')}</bdi></dd>
      <dt className="text-muted">{t('sources.published')}</dt><dd className="wrap-anywhere"><bdi>{source.published || t('sources.unspecified')}</bdi></dd>
      <dt className="text-muted">{t('sources.url')}</dt>
      <dd className="wrap-anywhere">{/^https?:\/\//i.test(source.url)
        ? <a href={source.url} target="_blank" rel="noopener noreferrer" className="text-accent hover:underline">
            <bdi dir="ltr">{source.url}</bdi> <ExternalLink size={13} className="inline" />
          </a>
        : source.url || t('sources.unspecified')}</dd>
    </dl>
    <section aria-label={t('sources.text')}>
      {source.text ? <p className="whitespace-pre-wrap wrap-anywhere leading-8">{source.text}</p> :
        <p className="text-sm text-muted">{t('sources.noText')}</p>}
    </section>
    {source.attachments.length > 0 && <section className="mt-8 border-t border-line pt-5">
      <h2 className="mb-1 flex items-center gap-2 text-sm font-semibold text-ink"><Paperclip size={16} />{t('sources.attachments')}</h2>
      <Attachments items={source.attachments} expired={expired} />
    </section>}
    <section className="mt-8 border-t border-line pt-5 text-sm">
      <h2 className="mb-3 flex items-center gap-2 font-semibold text-ink"><BookOpen size={16} />{t('sources.documents')}</h2>
      {!source.documents.length && <p className="text-muted">{t('sources.noDocuments')}</p>}
      {source.documents.map(item => <a key={item.id} href={'#doc/' + item.id}
        className="flex items-center gap-2 py-2 text-accent hover:underline">
        <ArrowUpRight size={15} className="shrink-0" /><bdi className="wrap-anywhere">{item.title}</bdi>
      </a>)}
    </section>
    <Snapshots source={source} pinned={Boolean(version)} />
    {manage && <SourceAccess id={id} title={source.title} expired={expired} close={() => setManage(false)} />}
  </>;
}

export function SourceLibrary({ route, expired, onDirty }: Props) {
  const { t } = useLanguage();
  if (route === 'sources') return <Catalog expired={expired} />;
  const create = /^sources\/new(?:\/([a-zA-Z0-9_-]{1,128}))?$/.exec(route);
  const item = /^source\/([a-zA-Z0-9_-]{1,128})(?:\/(new)|\/snapshots\/([1-9]\d*))?$/.exec(route);
  const version = item?.[3] ? Number(item[3]) : undefined;
  return <>
    <a className="mb-6 inline-flex items-center gap-2 text-sm text-accent hover:underline" href="#sources">
      <ArrowLeft size={15} />{t('sources.library')}
    </a>
    {create || item?.[2] ? <SourceEditor key={route} expired={expired} onDirty={onDirty}
      {...(create?.[1] && { documentId: create[1] })} {...(item?.[1] && { id: item[1] })} /> :
      item?.[1] && (version === undefined || Number.isSafeInteger(version)) ?
        <Details key={route} id={item[1]} version={version} expired={expired} /> :
      <p role="alert" className="text-warning">{t('sources.missing')}</p>}
  </>;
}
