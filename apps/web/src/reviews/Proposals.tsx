import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ProposalView, ReviewDecision } from '@prism/contracts';
import { RequestError } from '@/documents/api';
import { agentLabel } from '@/agents/identity';
import { useLanguage } from '@/hooks/useLanguage';
import { reviewRequest, useReviewList } from './api';

type Props = { refresh: number; expired: () => void; updated: () => void };
type Pending = { id: string; body: ReviewDecision };
const states = ['pending', 'accepted', 'rejected'] as const;
const code = 'mt-1 max-h-64 overflow-auto rounded-lg bg-sidebar p-3 text-xs leading-6 whitespace-pre-wrap wrap-anywhere';

function Preview({ item }: { item: ProposalView }) {
  const { t, language } = useLanguage();
  const { target, result, baseVersion, currentVersion, createdAt, decidedAt, agentName } = item;
  const time = new Date(createdAt);
  return <>
    <div className="flex flex-wrap justify-between gap-2 text-xs text-muted">
      <bdi>{t('agents.author', { name: agentLabel(agentName, item.agentId) })}</bdi>
      <time dateTime={time.toISOString()}>{time.toLocaleString(language)}</time>
    </div>
    <h2 className="mt-2 font-semibold text-ink">{item.kind === 'child' ? t('proposals.child', { title: item.title }) :
      t('proposals.paragraph')}</h2>
    <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-muted">
      {target ? <>
        <a href={'#doc/' + target.id} className="text-accent hover:underline">
          {t('proposals.target', { title: target.title, version: currentVersion })}
        </a>
        <a href={'#doc/' + target.id + '/revisions/' + baseVersion} className="hover:underline">
          {t('proposals.base', { version: baseVersion })}
        </a>
      </> : <span>{t('proposals.missing')}</span>}
    </div>
    <div className={'mt-4 grid gap-3 ' + (item.kind === 'paragraph' ? 'sm:grid-cols-2' : '')}>
      {item.kind === 'paragraph' && <div className="min-w-0">
        <h3 className="text-xs font-medium text-muted">{t('proposals.before')}</h3>
        <pre className={code}>{item.before}</pre>
      </div>}
      <div className="min-w-0">
        <h3 className="text-xs font-medium text-muted">{t('proposals.after')}</h3>
        <pre className={code}>{item.markdown || t('pages.emptyBody')}</pre>
      </div>
    </div>
    {decidedAt !== undefined && <p className="mt-3 text-xs text-muted">
      {t('proposals.' + item.status)} · {new Date(decidedAt).toLocaleString(language)}
    </p>}
    {result && <a className="mt-2 inline-block text-accent hover:underline"
      href={'#doc/' + result.documentId + '/revisions/' + result.version}>
      {t('proposals.result', { version: result.version })}
    </a>}
  </>;
}

export function Proposals({ refresh, expired, updated }: Props) {
  const { t } = useLanguage();
  const [status, setStatus] = useState<ProposalView['status']>('pending');
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<Pending>();
  const [changed, setChanged] = useState(false);
  const [receipt, setReceipt] = useState<ProposalView>();
  const feed = useReviewList<ProposalView>('proposals?status=' + status + '&limit=20', refresh, expired);

  async function send(request: Pending) {
    if (busy) return;
    setBusy(true);
    setReceipt(undefined);
    setChanged(false);
    try {
      const item = await reviewRequest<ProposalView>('proposals/' + request.id, AbortSignal.timeout(15_000), request.body);
      if (item.id !== request.id || item.status !== (request.body.decision === 'accept' ? 'accepted' : 'rejected')) throw new Error();
      setRetry(undefined);
      setReceipt(item);
      updated();
    } catch (error) {
      if (error instanceof RequestError && error.reason === 'expired') expired();
      else if (error instanceof RequestError && error.reason === 'changed') {
        setChanged(true);
        setRetry(undefined);
        feed.reload();
      } else setRetry(request);
    } finally {
      setBusy(false);
    }
  }

  function decide(item: ProposalView, decision: ReviewDecision['decision']) {
    if (busy || retry || (decision === 'accept' && !item.canAccept)) return;
    if (window.confirm(t('proposals.' + decision + 'Prompt', { name: agentLabel(item.agentName, item.agentId) }))) {
      void send({ id: item.id, body: { requestId: crypto.randomUUID(), baseVersion: item.baseVersion, decision } });
    }
  }

  return <>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-3xl font-bold text-ink">{t('proposals.title')}</h1>
      <button className="flex items-center gap-2 text-sm text-accent hover:underline" disabled={busy}
        onClick={() => { setChanged(false); feed.reload(); }}>
        <RefreshCw size={15} />{t('proposals.reload')}
      </button>
    </div>
    <p className="mt-3 text-sm leading-6 text-muted">{t('proposals.hint')}</p>
    <div className="my-5 flex flex-wrap gap-2 text-sm">
      {states.map(state => <button key={state} aria-pressed={state === status} disabled={busy || Boolean(retry)}
        onClick={() => { setChanged(false); setReceipt(undefined); setStatus(state); }}
        className="rounded-lg px-3 py-2 hover:bg-sidebar aria-pressed:bg-selected aria-pressed:text-accent">
        {t('proposals.' + state)}
      </button>)}
    </div>
    {changed && <p role="alert" className="mb-4 text-sm text-warning">{t('proposals.changed')}</p>}
    {retry && <p role="alert" className="mb-4 text-sm text-warning">
      {t('proposals.unknown')}{' '}
      <button disabled={busy} onClick={() => void send(retry)} className="text-accent underline">
        {t('proposals.' + retry.body.decision + 'Retry')}
      </button>
    </p>}
    {receipt && <p role="status" className="mb-5 rounded-lg bg-selected p-3 text-sm text-accent">
      {t('proposals.' + receipt.status)}{' '}
      {receipt.result && <a className="underline" href={'#doc/' + receipt.result.documentId + '/revisions/' + receipt.result.version}>
        {t('proposals.result', { version: receipt.result.version })}
      </a>}
    </p>}
    <ol className="space-y-5">
      {feed.batch?.items.map(item => <li key={item.id} className="rounded-xl border border-line p-4 text-sm leading-6 wrap-anywhere">
        <Preview item={item} />
        {item.status === 'pending' && <>
          {!item.canAccept && <p className="mt-3 text-xs text-warning">{t('proposals.blocked')}</p>}
          <div className="mt-4 flex flex-wrap justify-end gap-4">
            <button className="text-warning hover:underline disabled:opacity-50" disabled={busy || Boolean(retry)}
              onClick={() => decide(item, 'reject')}>{t('proposals.reject')}</button>
            <button className="primary disabled:opacity-50" disabled={!item.canAccept || busy || Boolean(retry)}
              onClick={() => decide(item, 'accept')}>{t('proposals.accept')}</button>
          </div>
        </>}
      </li>)}
    </ol>
    {feed.failed ? <p role="alert" className="py-4 text-sm text-warning">{t('pages.loadFailed')}{' '}
      <button className="text-accent underline" onClick={feed.reload}>{t('auth.retry')}</button></p> :
      feed.loading ? <p role="status" className="py-4 text-muted">{t('pages.loading')}</p> :
        !feed.batch?.items.length ? <p className="py-6 text-sm text-muted">{t('proposals.empty')}</p> :
          feed.batch.next && <button className="py-4 text-sm text-accent" onClick={feed.loadMore}>{t('proposals.more')}</button>}
  </>;
}
