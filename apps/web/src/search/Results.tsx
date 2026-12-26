import { useEffect, useState } from 'react';
import { ArrowUpRight, FileText, Library, MapPin } from 'lucide-react';
import { snapshotPath, type SearchHit, type SearchRequest, type SearchResults } from '@prism/contracts';
import { referencePath } from '@/documents/referencePath';
import { useLanguage } from '@/hooks/useLanguage';

type Props = {
  request: SearchRequest;
  expired: () => void;
  choose?: (item: SearchHit) => void;
};

type Failure = 'failed' | 'missing' | 'invalid' | 'cursor_changed' | 'limited';

function Snippet({ text, query }: { text: string; query: string }) {
  const words = query.split(/\s+/u).filter(Boolean).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return text;
  const parts = text.split(new RegExp('(' + words.join('|') + ')', 'iu'));
  return parts.map((part, i) => i % 2 ? <mark key={i} className="rounded-sm bg-selected font-medium text-accent">{part}</mark> : part);
}

function Result({ hit, query, choose }: { hit: SearchHit; query: string; choose: Props['choose'] }) {
  const { t } = useLanguage();
  const document = hit.kind === 'document';
  const link = document ? referencePath(hit.id, hit.version, hit.anchorId) : snapshotPath(hit.id, hit.version);
  const path = hit.path?.filter(entry => entry.id !== hit.id).map(entry => entry.title).join(' / ');
  const Icon = document ? FileText : Library;
  const context = <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs leading-5 text-muted">
    <Icon size={14} className="shrink-0" />{t('search.' + hit.kind)}
    {path && <bdi className="min-w-0 wrap-anywhere">{path}</bdi>}
    <bdi className="font-mono" title={hit.id}>{hit.id.slice(0, 8)}</bdi>
  </span>;
  if (choose) return <button type="button" onClick={() => choose(hit)}
    className="block w-full rounded-lg p-3 text-left hover:bg-sidebar focus:bg-selected focus-visible:-outline-offset-2">
    <bdi className="mb-1 block wrap-anywhere font-medium text-ink">{hit.title}</bdi>
    {context}
  </button>;
  return <div className="min-w-0 space-y-2 py-5">
    {context}
    <a href={link} className="group block min-w-0 space-y-1.5">
      <h2 className="wrap-anywhere text-lg font-semibold text-ink group-hover:text-accent">
        <bdi>{hit.title}</bdi><ArrowUpRight className="ml-1 inline text-muted" size={15} />
      </h2>
      {hit.snippet && <p className="whitespace-pre-wrap wrap-anywhere text-sm leading-6">
        <Snippet text={hit.snippet} query={query} />
      </p>}
    </a>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted">
      <span className="rounded-md bg-sidebar px-2 py-1">{t('search.field.' + hit.field)}</span>
      <a href={link} className="inline-flex items-center gap-1 hover:text-accent">
        {t(document ? 'history.version' : 'sources.snapshot', { version: hit.version })}
        {hit.anchorId && <><MapPin className="ml-1" size={13} />{t('search.paragraph')}</>}
      </a>
      <a className="ml-auto py-1 text-accent hover:underline"
        href={document ? referencePath(hit.id) : '#source/' + hit.id}>{t('search.latest')}</a>
    </div>
  </div>;
}

export function Results({ request, expired, choose }: Props) {
  const { t } = useLanguage();
  const [data, setData] = useState<SearchResults>();
  const [failure, setFailure] = useState<Failure>();
  const [load, setLoad] = useState<{ cursor?: string }>({});
  const pending = !failure && (!data || load.cursor === data.next);
  const choosing = Boolean(choose);
  useEffect(() => {
    const controller = new AbortController();
    async function run() {
      try {
        const response = await fetch('/api/v1/search', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' },
          cache: 'no-store', credentials: 'same-origin', redirect: 'error',
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
          body: JSON.stringify({ ...request, ...load }),
        });
        if (controller.signal.aborted) return;
        if (response.status === 401) {
          expired();
          setData(undefined);
          setFailure('failed');
          return;
        }
        if (!response.ok) {
          const { error } = await response.json();
          if (controller.signal.aborted) return;
          if (error === 'cursor_changed' || error === 'missing') setData(undefined);
          setFailure(error === 'cursor_changed' || error === 'missing' || error === 'invalid' || error === 'limited'
            ? error : 'failed');
          return;
        }
        const batch: SearchResults = await response.json();
        if (controller.signal.aborted) return;
        setData(previous => load.cursor && previous ? { ...batch, items: [...previous.items, ...batch.items] } : batch);
      } catch {
        if (!controller.signal.aborted) setFailure('failed');
      }
    }
    const timer = setTimeout(() => void run(), choosing && request.query && !load.cursor ? 180 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [request, expired, load, choosing]);

  return <section aria-label={t(choose ? 'search.options' : 'search.results')} className="min-w-0 text-sm">
    {data && <>
      {!choose && <div className="space-y-3 border-b border-line pb-3" role="status">
        <p className="font-medium text-ink">{t('search.count', { total: data.total })}</p>
        {data.semantic !== 'off' && <p className="rounded-lg bg-sidebar p-3 text-xs leading-5 text-muted">
          {t('search.semantic.' + data.semantic)}
        </p>}
      </div>}
      {!data.items.length && <p className="py-8 text-center text-muted">{t('search.empty')}</p>}
      <ul className="divide-y divide-line">
        {data.items.map(hit => <li key={hit.kind + '/' + hit.id}>
          <Result hit={hit} query={request.query ?? ''} choose={choose} />
        </li>)}
      </ul>
    </>}
    {failure ? <p role="alert" className="my-4 text-warning">
      {t('search.' + failure)}{' '}
      <button type="button" className="text-accent underline" onClick={() => {
        setLoad(data ? { ...load } : {});
        setFailure(undefined);
      }}>{t(failure === 'cursor_changed' ? 'search.restart' : 'auth.retry')}</button>
    </p> : pending ? <p role="status" className="py-3 text-muted">{t('search.busy')}</p> :
      data?.next && <button type="button" className="my-3 rounded-lg border border-line px-4 py-2 text-accent hover:bg-sidebar"
        onClick={() => setLoad({ cursor: data.next! })}>{t('pages.more')}</button>}
  </section>;
}
