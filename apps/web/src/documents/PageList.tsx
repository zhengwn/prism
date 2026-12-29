import { useEffect, useState, type ReactNode } from 'react';
import { ArrowUpRight, ChevronRight, FileText, PenLine, Plus } from 'lucide-react';
import type { Children, PageSummary } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { listPages, RequestError } from './api';

export type TreeState = {
  current: string;
  expanded: Set<string>;
  toggle: (id: string) => void;
  choose?: (page: PageSummary) => void;
};

type Props = {
  parent: string | null;
  tree?: TreeState;
  refresh: number;
  expired: () => void;
  empty?: ReactNode;
};

export function PageList({ parent, tree, refresh, expired, empty }: Props) {
  const { t, language } = useLanguage();
  const [pages, setPages] = useState<Children & { refresh: number; count: number }>();
  const [count, setCount] = useState(1);
  const [failedRefresh, setFailedRefresh] = useState<number>();
  const error = failedRefresh === refresh;
  const loading = !error && (pages?.refresh !== refresh || pages.count !== count);

  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    async function load(previous?: typeof pages) {
      const items = previous ? [...previous.items] : [];
      let next = previous?.next ?? null;
      for (let i = previous?.count ?? 0; i < count; i++) {
        const batch = await listPages(parent, next, controller.signal);
        if (controller.signal.aborted) return;
        items.push(...batch.items);
        next = batch.next;
        if (!next) break;
      }
      setPages({ items, next, refresh, count });
    }
    // Only "load more" can reuse the cursor. If its page moved or was trashed,
    // rebuild the requested batches once. A missing parent still reaches retry.
    const previous = pages?.refresh === refresh ? pages : undefined;
    void load(previous).catch(reason => {
      if (!controller.signal.aborted && previous?.next && reason instanceof RequestError && reason.reason === 'missing') {
        return load();
      }
      throw reason;
    }).catch(reason => {
      if (controller.signal.aborted) return;
      if (reason instanceof RequestError && reason.reason === 'expired') expired();
      setFailedRefresh(refresh);
    });
    return () => controller.abort();
  }, [parent, pages, refresh, count, loading, expired]);

  const home = !parent && !tree;
  const retry = error && (
    <button type="button" onClick={() => setFailedRefresh(undefined)} className="p-2 text-warning">{t('pages.retry')}</button>
  );
  if (home && pages?.items.length === 0) return (
    <section className="flex flex-col items-center rounded-2xl border border-line bg-sidebar px-6 py-16 text-center">
      <div aria-hidden className="relative mb-6 h-24 w-24">
        <div className="absolute left-1 top-2 h-20 w-16 -rotate-12 rounded-lg border border-line bg-selected" />
        <div className="absolute left-5 top-1 h-20 w-16 rotate-6 rounded-lg border border-line bg-paper p-3">
          <div className="mb-3 h-1 w-5 rounded-sm bg-accent" />
          <div className="mb-2 h-1 rounded-sm bg-line" />
          <div className="mb-2 h-1 rounded-sm bg-line" />
          <div className="h-1 w-6 rounded-sm bg-line" />
        </div>
        <PenLine size={34} className="absolute bottom-1 right-0 rounded-full bg-accent p-2 text-paper" />
      </div>
      <h2 className="mb-3 text-xl font-semibold text-ink">{t('pages.first')}</h2>
      <p className="mb-7 max-w-sm text-sm leading-6 text-muted">{empty ?? t('pages.intro')}</p>
      <a href="#new" className="primary"><Plus size={16} />{t('pages.new')}</a>
      {retry}
    </section>
  );
  return (
    <div className="min-w-0 text-sm">
      {home && pages && <div className="flex items-center justify-between border-b border-line pb-3">
        <h2 className="font-semibold">{t('pages.roots')}</h2>
        <a href="#new" className="primary"><Plus size={16} />{t('pages.new')}</a>
      </div>}
      {pages?.items.map(item => {
        const { id, title } = item;
        const open = tree?.expanded.has(id);
        if (!tree) return (
          <a key={id} href={'#doc/' + id} className="flex items-center gap-3 border-b border-line py-4 hover:text-accent">
            <FileText size={17} className="shrink-0 text-muted" />
            <span className="truncate">{title}</span>
            <time className="ml-auto shrink-0 text-xs text-muted" dateTime={new Date(item.updatedAt).toISOString()}>
              {new Date(item.updatedAt).toLocaleDateString(language === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'medium' })}
            </time>
            <ArrowUpRight size={15} className="shrink-0 text-muted" />
          </a>
        );
        return (
          <div key={id}>
            <div className={`group flex items-center rounded-lg px-1 hover:bg-selected ${tree.current === id ? 'bg-selected text-accent' : ''}`}>
              {item.hasChildren ? (
                <button type="button" aria-label={t(open ? 'pages.collapse' : 'pages.expand', { title })}
                  aria-expanded={open} className="rounded-sm p-1 text-muted hover:text-accent" onClick={() => tree.toggle(id)}>
                  <ChevronRight className={open ? 'rotate-90' : ''} size={15} />
                </button>
              ) : <span className="w-[23px] shrink-0" />}
              {tree.choose ? (
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-2">
                  <input type="radio" name="rootId" value={id} checked={tree.current === id}
                    className="shrink-0 accent-accent" onChange={() => tree.choose?.(item)} />
                  <bdi className="wrap-anywhere">{title}</bdi>
                </label>
              ) : <>
                <a href={'#doc/' + id} title={title} aria-current={tree.current === id ? 'page' : undefined}
                  className="flex min-w-0 flex-1 items-center gap-2 py-2 aria-[current=page]:font-medium">
                  <FileText size={15} className="shrink-0" /><span className="truncate">{title}</span>
                </a>
                <a aria-label={t('pages.childOf', { title })} href={'#new/' + id}
                  className="rounded-sm p-1 text-muted opacity-0 hover:text-accent focus:opacity-100 group-hover:opacity-100">
                  <Plus size={15} />
                </a>
              </>}
            </div>
            {item.hasChildren && open && (
              <div className="ml-4 border-l border-line pl-1">
                <PageList parent={id} tree={tree} refresh={refresh} expired={expired} />
              </div>
            )}
          </div>
        );
      })}
      {loading && !pages && <p className="px-3 py-2 text-xs text-muted">{t('pages.loading')}</p>}
      {retry}
      {!error && pages?.next && (
        <button type="button" disabled={loading} className="p-2 text-accent" onClick={() => setCount(n => n + 1)}>
          {t(loading && pages.refresh === refresh ? 'pages.loading' : 'pages.more')}
        </button>
      )}
      {!error && pages?.items.length === 0 && (empty ??
        <p className="px-2 py-2 text-xs text-muted">{t(tree ? 'pages.noPages' : 'pages.noChildren')}</p>
      )}
    </div>
  );
}
