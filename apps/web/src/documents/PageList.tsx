import { useEffect, useState } from 'react';
import { ArrowUpRight, ChevronRight, FileText, PenLine, Plus } from 'lucide-react';
import type { Children } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { listPages, RequestError } from './api';

export type TreeState = {
  current: string;
  expanded: Set<string>;
  toggle: (id: string) => void;
};

type Props = {
  parent: string | null;
  tree?: TreeState;
  refresh: number;
  expired: () => void;
};

export function PageList({ parent, tree, refresh, expired }: Props) {
  const { t, language } = useLanguage();
  const [pages, setPages] = useState<Children>();
  const [after, setAfter] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    void listPages(parent, after, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setPages(previous => after && previous
        ? { items: [...previous.items, ...result.items], next: result.next } : result);
      setLoading(false);
    }, reason => {
      if (controller.signal.aborted) return;
      if (reason instanceof RequestError && reason.reason === 'expired') expired();
      setError(true);
      setLoading(false);
    });
    return () => controller.abort();
  }, [parent, after, retry, expired]);

  const home = !parent && !tree;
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
      <p className="mb-7 max-w-sm text-sm leading-6 text-muted">{t('pages.intro')}</p>
      <a href="#new" className="primary"><Plus size={16} />{t('pages.new')}</a>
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
              <a href={'#doc/' + id} title={title} aria-current={tree.current === id ? 'page' : undefined}
                className="flex min-w-0 flex-1 items-center gap-2 py-2 aria-[current=page]:font-medium">
                <FileText size={15} className="shrink-0" /><span className="truncate">{title}</span>
              </a>
              <a aria-label={t('pages.childOf', { title })} href={'#new/' + id}
                className="rounded-sm p-1 text-muted opacity-0 hover:text-accent focus:opacity-100 group-hover:opacity-100">
                <Plus size={15} />
              </a>
            </div>
            {item.hasChildren && open && (
              <div className="ml-4 border-l border-line pl-1">
                <PageList parent={id} tree={tree} refresh={refresh} expired={expired} />
              </div>
            )}
          </div>
        );
      })}
      {loading && <p className="px-3 py-2 text-xs text-muted">{t('pages.loading')}</p>}
      {error && <button onClick={() => {
        setError(false);
        setLoading(true);
        setRetry(n => n + 1);
      }} className="p-2 text-warning">{t('pages.retry')}</button>}
      {!loading && !error && pages?.next && (
        <button className="p-2 text-accent" onClick={() => {
          setLoading(true);
          setAfter(pages.next);
        }}>{t('pages.more')}</button>
      )}
      {pages?.items.length === 0 && (
        <p className="px-2 py-2 text-xs text-muted">{t(tree ? 'pages.noPages' : 'pages.noChildren')}</p>
      )}
    </div>
  );
}
