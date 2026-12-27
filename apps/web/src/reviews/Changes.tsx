import { useEffect, useState } from 'react';
import { BadgeCheck, GitCompareArrows, RefreshCw } from 'lucide-react';
import type { Confirmation, DocumentChange, HistoricalPage, LibraryPage, SearchHit } from '@prism/contracts';
import { readRevision, RequestError } from '@/documents/api';
import { RevisionDiff } from '@/documents/RevisionDiff';
import { agentLabel } from '@/agents/identity';
import { useLanguage } from '@/hooks/useLanguage';
import { TargetPicker } from '@/search/SearchPage';
import { reviewRequest, useReviewList } from './api';

type Session = { expired: () => void };
type Props = Session & { username: string; refresh: number; recent?: boolean };

export function ConfirmRevision({ page, updated, expired }: Session & { page: LibraryPage; updated: () => void }) {
  const { t, language } = useLanguage();
  const [complete, setComplete] = useState<number>();
  const [state, setState] = useState<'ready' | 'busy' | 'changed' | 'retry'>('ready');
  const [requestId] = useState(() => crypto.randomUUID());
  const confirmed = page.confirmedAt ?? complete;
  async function confirm() {
    if (state === 'busy' || (state !== 'retry' && !window.confirm(t('changes.confirmPrompt', { version: page.version })))) return;
    setState('busy');
    try {
      const result = await reviewRequest<Confirmation>('documents/' + page.id + '/confirm', AbortSignal.timeout(15_000),
        { requestId, baseVersion: page.version });
      if (result.id !== page.id || result.version !== page.version || !Number.isSafeInteger(result.confirmedAt)) throw new Error();
      setComplete(result.confirmedAt);
      updated();
    } catch (error) {
      if (error instanceof RequestError && error.reason === 'expired') expired();
      setState(error instanceof RequestError && error.reason === 'changed' ? 'changed' : 'retry');
    }
  }
  return <div className="mb-8 flex flex-wrap items-center gap-3 text-xs leading-6">
    {confirmed !== undefined ? <span className="flex items-center gap-1 text-accent">
      <BadgeCheck size={15} />{t('changes.confirmedAt', { time: new Date(confirmed).toLocaleString(language) })}
    </span> : <>
      <span className="text-muted">{t('changes.unconfirmed')}</span>
      {state === 'changed' ? <>
        <span role="alert" className="text-warning">{t('changes.changed')}</span>
        <button className="text-accent underline" onClick={updated}>{t('changes.reload')}</button>
      </> : <>
        {state === 'retry' && <span role="alert" className="text-warning">{t('changes.unknown')}</span>}
        <button className="flex items-center gap-1 text-accent hover:underline disabled:opacity-50"
          disabled={state === 'busy'} onClick={confirm}>
          <BadgeCheck size={15} />{t(state === 'retry' ? 'changes.retry' : 'changes.confirm', { version: page.version })}
        </button>
      </>}
    </>}
  </div>;
}

function Comparison({ item, expired }: Session & { item: DocumentChange }) {
  const { t } = useLanguage();
  const [pages, setPages] = useState<[HistoricalPage, HistoricalPage]>();
  const [failed, setFailed] = useState(false);
  const { documentId, version } = item;
  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([
      readRevision(documentId, version - 1, controller.signal),
      readRevision(documentId, version, controller.signal),
    ]).then(pair => {
      if (!controller.signal.aborted) setPages(pair);
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof RequestError && error.reason === 'expired') expired();
      setFailed(true);
    });
    return () => controller.abort();
  }, [documentId, version, expired]);
  if (failed) return <p role="alert" className="text-warning">{t('pages.loadFailed')}</p>;
  if (!pages) return <p role="status">{t('pages.loading')}</p>;
  return <div className="mt-4"><RevisionDiff before={pages[0]} after={pages[1]} expired={expired} /></div>;
}

function Row({ item, username, expired }: Session & { item: DocumentChange; username: string }) {
  const { t, language } = useLanguage();
  const [compare, setCompare] = useState(false);
  const { documentId, version, agentName, changes, path, title } = item;
  const href = '#doc/' + documentId;
  const time = new Date(item.updatedAt);
  return <li className="min-w-0 py-4 text-sm wrap-anywhere">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <a className="font-semibold text-ink hover:text-accent" href={href} aria-label={t('changes.open', { title })}>
        <bdi>{title}</bdi>
      </a>
      <time className="text-xs text-muted" dateTime={time.toISOString()}>
        {time.toLocaleString(language, { dateStyle: 'medium', timeStyle: 'short' })}
      </time>
    </div>
    {path.length > 0 && <p className="mt-1 text-xs text-muted">{path.map(doc => doc.title).join(' / ')}</p>}
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-muted">
      <bdi>{agentName ? t('agents.author', { name: agentLabel(agentName, item.authorId) }) : username}</bdi>
      <span>{changes.map(kind => t('changes.kind.' + kind)).join(' · ')}</span>
      <a className="text-accent hover:underline" href={href + '/revisions/' + version}>{t('history.version', { version })}</a>
      {item.confirmedAt !== undefined && <span className="text-accent">{t('changes.confirmed')}</span>}
      {version > 1 && <button aria-expanded={compare} className="flex items-center gap-1 text-accent hover:underline"
        onClick={() => setCompare(!compare)}>
        <GitCompareArrows size={14} />
        {compare ? t('history.closeDiff') : t('changes.compare', { before: version - 1, after: version })}
      </button>}
    </div>
    {compare && <Comparison item={item} expired={expired} />}
  </li>;
}

export function Changes({ recent, username, refresh, expired }: Props) {
  const { t } = useLanguage();
  const [authorId, setAuthorId] = useState('');
  const [root, setRoot] = useState<SearchHit>();
  const [choosing, setChoosing] = useState(false);
  const params = new URLSearchParams(recent ? { latest: '1', limit: '5' } : { limit: '20' });
  if (authorId) params.set('authorId', authorId);
  if (root) params.set('rootId', root.id);
  const feed = useReviewList<DocumentChange>('changes?' + params, refresh, expired);
  const { batch, loading, failed, reload } = feed;
  const title = t(recent ? 'changes.recent' : 'changes.title');
  if (recent && !failed && !batch?.items.length) return null;
  return <section aria-label={title} className={recent ? 'mb-10' : ''}>
    <div className="flex flex-wrap items-center justify-between gap-3">
      {recent ? <><h2 className="text-base font-semibold text-ink">{title}</h2>
        <a className="text-sm text-accent hover:underline" href="#changes">{t('changes.all')}</a></> :
        <><h1 className="text-3xl font-bold text-ink">{title}</h1>
          <button className="flex items-center gap-2 text-sm text-accent hover:underline" onClick={reload}>
            <RefreshCw size={15} />{t('changes.reload')}
          </button></>}
    </div>
    {!recent && <div className="my-6 flex flex-wrap items-center gap-3 text-sm">
      <label className="flex min-w-0 items-center gap-2 whitespace-nowrap">{t('changes.author')}
        <select className="min-w-0 rounded-lg border border-line bg-paper p-2 text-ink" value={authorId}
          onChange={e => setAuthorId(e.target.value)}>
          <option value="">{t('changes.everyone')}</option>
          <option value="owner">{t('changes.owner', { username })}</option>
          {feed.authors.map(item => <option key={item.id} value={item.id}>{t('agents.author', { name: agentLabel(item.name, item.id) })}</option>)}
        </select>
      </label>
      <button className="text-left wrap-anywhere text-accent hover:underline" onClick={() => setChoosing(true)}>
        {root ? [...root.path ?? [], root].map(doc => doc.title).join(' / ') : t('search.pick.root')}
      </button>
      {root && <button className="text-muted hover:text-accent" onClick={() => setRoot(undefined)}>{t('search.clear.root')}</button>}
      {choosing && <TargetPicker mode="root" expired={expired} close={() => setChoosing(false)}
        choose={hit => { setRoot(hit); setChoosing(false); }} />}
    </div>}
    {batch && feed.restarted && <p role="status" className="mb-4 text-sm text-muted">{t('changes.restarted')}</p>}
    {batch && <ol className="divide-y divide-line border-y border-line">
      {batch.items.map(item => <Row key={item.documentId + ':' + item.version} item={item} username={username} expired={expired} />)}
    </ol>}
    {failed ? <p role="alert" className="py-4 text-sm text-warning">{t('pages.loadFailed')}{' '}
      <button className="text-accent underline" onClick={reload}>{t('auth.retry')}</button></p> :
      loading ? <p role="status" className="py-4 text-muted">{t('pages.loading')}</p> :
        !batch?.items.length ? <p className="py-6 text-muted">{t('changes.empty')}</p> :
          !recent && batch.next && <button className="py-4 text-sm text-accent" onClick={feed.loadMore}>{t('changes.more')}</button>}
  </section>;
}
