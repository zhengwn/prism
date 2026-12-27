import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, ChevronDown, Code2, Copy, Heading, Link2, ListTree, Pilcrow } from 'lucide-react';
import type { DocumentAnchor, DocumentLink, LibraryPage, PageReferences } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { getReferences, RequestError } from './api';
import { Preview } from './Markdown';
import { referencePath } from './referencePath';

type Props = {
  page: LibraryPage;
  anchorId?: string | undefined;
  historical?: boolean;
  expired: () => void;
};

const batch = 40;

function scrollToAnchor(body: HTMLElement | null) {
  const mark = body?.querySelector<HTMLElement>('mark[data-prism-anchor]');
  if (!mark) return false;
  mark.focus({ preventScroll: true });
  mark.scrollIntoView({ block: 'center' });
  return true;
}

function Outline({ page, historical, anchorId, anchors, revisit, origin }: Omit<Props, 'expired'> & {
  anchors: DocumentAnchor[]; revisit: () => void; origin: string;
}) {
  const { t } = useLanguage();
  const [expanded, setExpanded] = useState(false);
  const [limit, setLimit] = useState(batch);
  const [copied, setCopied] = useState<{ index: number; fixed: boolean; internal: boolean; manual?: string }>();

  async function copy(index: number, fixed: boolean, internal = false) {
    const hash = referencePath(page.id, fixed ? page.version : undefined, anchors[index]!.id);
    const url = internal ? hash : origin + '/' + hash;
    try {
      await navigator.clipboard.writeText(url);
      setCopied({ index, fixed, internal });
    } catch {
      setCopied({ index, fixed, internal, manual: url });
    }
  }

  return <div className="mb-6 text-sm">
    <button aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
      className="flex items-center gap-2 font-medium text-muted hover:text-accent">
      <ListTree size={16} />{t('refs.outline')}<ChevronDown size={14} className={expanded ? 'rotate-180' : ''} />
    </button>
    {expanded && <nav aria-label={t('refs.outline')}
      className="mt-3 max-h-80 overflow-auto rounded-xl border border-line bg-sidebar p-2">
      {anchors.slice(0, limit).map((entry, index) => {
        const section = entry.kind === 'section';
        const label = entry.label || t('refs.untitled');
        const isCurrent = entry.id === anchorId;
        return <div key={entry.id}>
          <div className="flex items-center gap-1 rounded-lg px-1 hover:bg-paper">
            <a href={referencePath(page.id, historical ? page.version : undefined, entry.id)}
              aria-current={isCurrent ? 'location' : undefined} onClick={() => { if (isCurrent) revisit(); }}
              className={'flex min-w-0 flex-1 items-center gap-2 py-2 text-left hover:text-accent aria-[current]:text-accent '
                + (section ? 'font-medium text-ink' : 'pl-3 text-muted')}>
              {section ? <Heading size={14} className="shrink-0" /> : <Pilcrow size={14} className="shrink-0" />}
              <span className="sr-only">{t('refs.' + entry.kind)}</span>
              <bdi className="truncate">{label}</bdi>
            </a>
            {[false, true].map(fixed => {
              const action = t(fixed ? 'refs.copyFixed' : 'refs.copyLive', { version: page.version, label });
              return <button key={String(fixed)} title={action} aria-label={action} onClick={() => void copy(index, fixed)}
                className="flex shrink-0 items-center gap-1 rounded-md p-1.5 text-xs text-muted hover:bg-selected hover:text-accent">
                {fixed ? <Copy size={13} /> : <Link2 size={13} />}
                {t(fixed ? 'refs.fixed' : 'refs.live')}
              </button>;
            })}
            <button type="button" className="shrink-0 rounded-md p-1.5 text-muted hover:bg-selected hover:text-accent"
              aria-label={t('refs.copyPath', { label, version: page.version })} title={t('history.copyPath')}
              onClick={() => void copy(index, true, true)}><Code2 size={14} /></button>
          </div>
          {copied?.index === index && (copied.manual
            ? <input readOnly value={copied.manual} aria-label={t('refs.manual')} onFocus={e => e.target.select()}
                className="my-2 w-full rounded-md border border-line bg-paper p-2 text-xs" />
            : <p role="status" className="px-2 py-1 text-xs text-accent">
                {t(copied.internal ? 'history.copiedPath' : copied.fixed ? 'refs.copiedFixed' : 'refs.copiedLive', { version: page.version })}
              </p>)}
        </div>;
      })}
      {limit < anchors.length && <button className="p-2 text-accent"
        onClick={() => setLimit(limit + batch)}>{t('pages.more')}</button>}
    </nav>}
  </div>;
}

function Related({ links, incoming = false }: { links: DocumentLink[]; incoming?: boolean }) {
  const { t } = useLanguage();
  const [limit, setLimit] = useState(batch);
  const title = t(incoming ? 'refs.incoming' : 'refs.outgoing');
  return <section className="mt-8 border-t border-line pt-5 text-sm" aria-label={title}>
    <h2 className="mb-2 flex items-center gap-2 font-semibold text-ink">
      {title}<span className="text-xs font-normal text-muted">{links.length}</span>
    </h2>
    <ul className="divide-y divide-line">
      {links.slice(0, limit).map((link, index) => {
        // A backlink points to the citing document. Its version and location describe this page.
        const href = incoming ? referencePath(link.documentId) : referencePath(link.documentId, link.version, link.anchorId);
        return <li key={index}>
          <a className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3 hover:text-accent" href={href}>
            <ArrowUpRight size={15} className="shrink-0 text-muted" />
            <bdi className="min-w-0 flex-1 wrap-anywhere font-medium">{link.title}</bdi>
            <span className="text-xs text-muted">{link.version
              ? t(incoming ? 'refs.citesVersion' : 'refs.version', { version: link.version })
              : t(incoming ? 'refs.citesLive' : 'refs.live')}</span>
            {link.missingAnchor ? <span className="w-full pl-7 text-xs text-warning">{t('refs.anchorUnavailable')}</span>
              : link.anchorLabel && <bdi className="w-full wrap-anywhere pl-7 text-xs text-muted">{link.anchorLabel}</bdi>}
          </a>
        </li>;
      })}
    </ul>
    {limit < links.length && <button className="py-2 text-accent"
      onClick={() => setLimit(limit + batch)}>{t('pages.more')}</button>}
  </section>;
}

function DocumentBody({ page, historical = false, anchorId, expired }: Props) {
  const { t } = useLanguage();
  const body = useRef<HTMLDivElement>(null);
  const [result, setResult] = useState<PageReferences | 'failed'>();
  const [retry, setRetry] = useState(0);
  const [unrendered, setUnrendered] = useState<string>();
  const data = result === 'failed' ? undefined : result;
  const selected = anchorId ? data?.anchors.find(a => a.id === anchorId) : undefined;
  const selectedId = selected?.id;
  useEffect(() => {
    const controller = new AbortController();
    void getReferences(page.id, page.version, controller.signal).then(refs => {
      if (controller.signal.aborted) return;
      setResult(refs.documentId === page.id && refs.revision === page.version ? refs : 'failed');
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof RequestError && error.reason === 'expired') expired();
      setResult('failed');
    });
    return () => controller.abort();
  }, [page, retry, expired]);
  useEffect(() => {
    if (!selectedId) return;
    const frame = requestAnimationFrame(() => {
      setUnrendered(scrollToAnchor(body.current) ? undefined : selectedId);
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedId]);

  return <>
    {result === 'failed' && <p role="alert" className="mb-4 text-sm text-warning">
      {t('refs.failed')}{' '}
      <button className="text-accent hover:underline" onClick={() => {
        setResult(undefined);
        setRetry(n => n + 1);
      }}>{t('auth.retry')}</button>
    </p>}
    {anchorId !== undefined && data && (!selected || unrendered === anchorId) &&
      <p role="alert" className="mb-5 rounded-lg bg-sidebar p-3 text-sm text-warning">{t('refs.missing')}</p>}
    {data && data.anchors.length > 0 && <Outline page={page} historical={historical} anchorId={anchorId}
      origin={data.readingOrigin ?? location.origin} anchors={data.anchors} revisit={() => scrollToAnchor(body.current)} />}
    <div ref={body}><Preview source={page.markdown} origin={data?.readingOrigin} links={data?.links} anchor={selected} /></div>
    {data && data.links.length > 0 && <Related links={data.links} />}
    {data && data.backlinks.length > 0 && <Related links={data.backlinks} incoming />}
  </>;
}

export function References(props: Props) {
  return <DocumentBody key={props.page.id + ':' + props.page.version} {...props} />;
}
