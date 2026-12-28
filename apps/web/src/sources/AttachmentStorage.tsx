import { useCallback, useState } from 'react';
import { ArrowLeft, BookOpen, FileText, Paperclip, RefreshCw } from 'lucide-react';
import { referencePath, snapshotPath, type AttachmentInventory, type AttachmentUse, type AttachmentUses } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { request } from './api';
import { Size } from './Attachments';
import { useSourceData } from './useSourceData';

type Session = { expired: () => void };

function Heading({ title, refresh, loading }: { title: string; refresh: () => void; loading: boolean }) {
  const { t } = useLanguage();
  return <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
    <h1 className="text-3xl font-bold tracking-tight text-ink">{title}</h1>
    <button className="flex items-center gap-2 py-2 text-sm text-accent hover:underline disabled:opacity-50"
      disabled={loading} onClick={refresh}>
      <RefreshCw size={15} />{t('storage.refresh')}
    </button>
  </div>;
}

function Amounts({ data, groups }: { data: AttachmentInventory; groups: (keyof AttachmentInventory)[] }) {
  const { t, language } = useLanguage();
  return <dl className="divide-y divide-line text-sm">
    {groups.map(group => {
      const { files, bytes } = data[group];
      const warning = group === 'missing' && files > 0;
      return <div key={group} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3">
        <dt className={warning ? 'font-medium text-warning' : 'font-medium text-ink'}>{t('storage.group.' + group)}</dt>
        <dd className="flex flex-wrap items-baseline gap-x-4 tabular-nums">
          <span className="text-muted">{t('storage.files', { amount: files.toLocaleString(language) })}</span>
          <span className="min-w-20 text-right font-medium text-ink"><Size bytes={bytes} /></span>
        </dd>
        <dd className="w-full text-xs leading-5 text-muted">{t('storage.hint.' + group)}</dd>
      </div>;
    })}
  </dl>;
}

const inventory = (signal: AbortSignal) => request<AttachmentInventory>('attachment-storage', signal);

function Inventory({ expired }: Session) {
  const { t } = useLanguage();
  const { data, error, retry } = useSourceData(inventory, expired);
  return <>
    <Heading title={t('storage.title')} refresh={retry} loading={!data && !error} />
    <p className="text-sm leading-6 text-muted">{t('storage.scope')}</p>
    {error ? <p role="alert" className="mt-6 text-sm text-warning">{t('storage.failed')}</p> :
      !data ? <p role="status" className="mt-6 text-muted">{t('pages.loading')}</p> : <>
        {Object.values(data).every(item => !item.files) &&
          <p className="mt-6 rounded-xl bg-sidebar p-4 text-sm text-muted">{t('storage.empty')}</p>}
        <section className="mt-7">
          <h2 className="border-b border-line pb-2 font-semibold text-ink">{t('storage.bound')}</h2>
          <Amounts data={data} groups={['active', 'trash', 'history', 'missing']} />
          <p className="mt-1 rounded-lg bg-sidebar p-3 text-sm leading-6">{t('storage.find')}</p>
        </section>
        <section className="mt-8">
          <h2 className="font-semibold text-ink">{t('storage.preview')}</h2>
          <p className="mt-1 border-b border-line pb-3 text-sm leading-6 text-muted">{t('storage.readOnly')}</p>
          <Amounts data={data} groups={['unbound', 'staging']} />
        </section>
      </>}
  </>;
}

function Location({ item }: { item: AttachmentUse }) {
  const { t } = useLanguage();
  const { kind, targetId, version, state } = item;
  const Icon = kind === 'document' ? FileText : BookOpen;
  const label = <><bdi>{item.title}</bdi>{' · '}{t('storage.' + kind, { version })}</>;
  return <li className="flex items-start gap-3 py-4 text-sm">
    <Icon size={17} className="mt-0.5 shrink-0 text-muted" />
    <div className="min-w-0 flex-1 wrap-anywhere">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        {state === 'trash' ? <span className="font-medium text-ink">{label}</span> :
          <a className="font-medium text-accent hover:underline"
            href={kind === 'document' ? referencePath(targetId, version) : snapshotPath(targetId, version)}>{label}</a>}
        <span className="text-xs text-muted">{t('storage.state.' + state)}</span>
      </div>
      <p className="mt-1 flex items-start gap-1.5 text-muted">
        <Paperclip size={14} className="mt-0.5 shrink-0" /><bdi>{item.name}</bdi>
      </p>
      {state === 'trash' && <p className="mt-2 text-xs text-muted">{t('storage.restore')}{' '}
        <a className="text-accent hover:underline" href="#trash">{t('trash.check')}</a>
      </p>}
    </div>
  </li>;
}

function Uses({ id, expired }: Session & { id: string }) {
  const { t } = useLanguage();
  const [prior, setPrior] = useState<AttachmentUses>();
  const load = useCallback((signal: AbortSignal) => {
    const params = new URLSearchParams({ limit: '30' });
    if (prior?.next) params.set('after', String(prior.next));
    return request<AttachmentUses>('attachments/' + encodeURIComponent(id) + '/uses?' + params, signal);
  }, [id, prior]);
  const { data, error, retry } = useSourceData(load, expired);
  const changed = prior && data && prior.generation !== data.generation;
  const items = changed || error === 'missing' ? [] : [...(prior?.items ?? []), ...(data?.items ?? [])];
  function refresh() {
    setPrior(undefined);
    retry();
  }
  return <>
    <a href="#storage" className="mb-6 inline-flex items-center gap-2 text-sm text-accent hover:underline">
      <ArrowLeft size={15} />{t('storage.title')}
    </a>
    <Heading title={t('storage.uses')} refresh={refresh} loading={!data && !error} />
    <p className="mb-5 text-sm leading-6 text-muted">{t('storage.sameContent')}</p>
    {items.length > 0 && <ol aria-label={t('storage.uses')} className="divide-y divide-line border-y border-line">
      {items.map(item => <Location key={item.seq} item={item} />)}
    </ol>}
    {changed ? <p role="alert" className="mt-5 text-sm text-warning">{t('storage.changed')}</p> :
      error ? <p role="alert" className="mt-5 text-sm text-warning">
        {t(error === 'missing' ? 'storage.unavailable' : 'storage.failed')}{' '}
        <button className="text-accent underline" onClick={error === 'missing' ? refresh : retry}>{t('auth.retry')}</button>
      </p> : !data ? <p role="status" className="mt-5 text-muted">{t('pages.loading')}</p> :
      !items.length ? <p className="rounded-xl bg-sidebar p-4 text-sm text-muted">{t('storage.noUses')}</p> :
      data.next !== null && <button className="py-4 text-sm text-accent hover:underline" onClick={() => {
        setPrior({ ...data, items });
        retry();
      }}>{t('pages.more')}</button>}
  </>;
}

export function AttachmentStorage({ route, expired }: Session & { route: string }) {
  const id = route.split('/')[1];
  return id ? <Uses id={id} expired={expired} /> : <Inventory expired={expired} />;
}
