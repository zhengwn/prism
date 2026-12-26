import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { ArrowLeft, ChevronRight, FileText, Link2, Search, X } from 'lucide-react';
import { titleLimit, type DocumentAnchor, type DocumentMatches, type RevisionSummary } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { findPages, getReferences, listRevisions, RequestError } from './api';
import { referencePath } from './referencePath';

type Props = { expired: () => void; onClose: () => void; onInsert: (markdown: string) => void };
type Match = DocumentMatches['items'][number];
type Batch<T, C> = { items: T[]; next: C | null };
const field = 'w-full min-w-0 rounded-lg border border-line bg-paper px-3 py-2 text-ink';

function useResults<T, C>(load: (cursor: C | null, signal: AbortSignal) => Promise<Batch<T, C>>,
    expired: () => void, delay = 0) {
  const [data, setData] = useState<Batch<T, C>>();
  const [cursor, setCursor] = useState<C | null>(null);
  const [failed, setFailed] = useState(false);
  const pending = !data || (cursor !== null && cursor === data.next);
  useEffect(() => {
    if (!pending || failed) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void load(cursor, controller.signal).then(batch => {
        if (controller.signal.aborted) return;
        setData(prev => prev && cursor !== null ? { ...batch, items: [...prev.items, ...batch.items] } : batch);
      }, error => {
        if (controller.signal.aborted) return;
        if (error instanceof RequestError && error.reason === 'expired') expired();
        setFailed(true);
      });
    }, cursor === null ? delay : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [cursor, delay, expired, failed, load, pending]);
  return { items: data?.items, more: Boolean(data?.next), pending, failed,
    next: () => failed ? setFailed(false) : setCursor(data?.next ?? null) };
}

function ResultsStatus({ result }: { result: ReturnType<typeof useResults> }) {
  const { t } = useLanguage();
  if (result.failed) return <p role="alert" className="py-2 text-warning">
    {t('refs.failed')}{' '}<button type="button" className="text-accent underline" onClick={result.next}>{t('auth.retry')}</button>
  </p>;
  if (result.pending) return <p role="status" className="py-2 text-muted">{t('pages.loading')}</p>;
  return result.more && <button type="button" className="py-2 text-accent" onClick={result.next}>{t('pages.more')}</button>;
}

function Path({ item }: { item: Match }) {
  const { t } = useLanguage();
  return <span className="block min-w-0 wrap-anywhere">
    <bdi className="font-medium text-ink">{item.title}</bdi>
    <span className="mt-1 block text-xs leading-5 text-muted">
      {item.path.length ? item.path.map(parent => <span key={parent.id}>
        <bdi>{parent.title}</bdi><ChevronRight className="mx-1 inline" size={11} />
      </span>) : t('pages.roots') + ' · '}
      <bdi className="font-mono" title={item.id}>{item.id.slice(0, 8)}</bdi>
    </span>
  </span>;
}

function Results({ query, expired, choose }: Pick<Props, 'expired'> & { query: string; choose: (item: Match) => void }) {
  const { t } = useLanguage();
  const load = useCallback((after: string | null, signal: AbortSignal) => findPages(query, after, signal), [query]);
  const result = useResults<Match, string>(load, expired, query ? 150 : 0);
  return <div className="mt-3 max-h-[45vh] overflow-auto" aria-label={t('refs.results')} role="group">
    {result.items?.map(item => <button key={item.id} type="button" data-choice
      className="flex w-full items-start gap-3 rounded-xl px-3 py-3 text-left hover:bg-sidebar focus:bg-selected focus-visible:-outline-offset-2"
      onClick={() => choose(item)}>
      <FileText size={16} className="mt-0.5 shrink-0 text-muted" /><Path item={item} />
    </button>)}
    {result.items?.length === 0 && <p className="py-4 text-muted">{t('refs.empty')}</p>}
    <ResultsStatus result={result} />
  </div>;
}

function navigate(event: KeyboardEvent<HTMLDivElement>) {
  if (event.nativeEvent.isComposing) return;
  const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-choice]')];
  const target = event.target;
  const input = target instanceof HTMLInputElement;
  if (input && event.key === 'Enter') {
    event.preventDefault();
    options[0]?.click();
    return;
  }
  if (!options.length || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return;
  const index = options.findIndex(option => option === target);
  if (!input && index < 0) return;
  event.preventDefault();
  const next = index + (event.key === 'ArrowDown' ? 1 : -1);
  if (input && next < 0) options.at(-1)?.focus();
  else if (!options[next]) event.currentTarget.querySelector('input')?.focus();
  else options[next].focus();
}

type TargetProps = Pick<Props, 'expired' | 'onInsert'> & { item: Match };

function Address({ item, expired, onInsert, version, fixed, title }: TargetProps & {
  version: number; fixed: boolean; title: string;
}) {
  const { t } = useLanguage();
  const [anchors, setAnchors] = useState<DocumentAnchor[]>();
  const [anchorId, setAnchorId] = useState('');
  const [alias, setAlias] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (failed) return;
    const controller = new AbortController();
    void getReferences(item.id, version, controller.signal).then(data => {
      if (!controller.signal.aborted) setAnchors(data.anchors);
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof RequestError && error.reason === 'expired') expired();
      setFailed(true);
    });
    return () => controller.abort();
  }, [item.id, version, expired, failed]);
  if (failed) return <p role="alert" className="text-warning">{t('refs.failed')}{' '}
    <button type="button" className="text-accent underline" onClick={() => setFailed(false)}>{t('auth.retry')}</button>
  </p>;
  if (!anchors) return <p role="status" className="text-muted">{t('pages.loading')}</p>;
  const label = anchors.find(a => a.id === anchorId)?.label;
  const text = alias ?? (label ? title + ' · ' + label : title);
  return <form className="grid gap-4" onSubmit={event => {
    event.preventDefault();
    if (!text.trim()) return;
    // This is the literal label of one Markdown link, including when inserted in a table.
    const caption = text.trim().replace(/[\\[\]`*_~<>&|]/g, '\\$&');
    onInsert('[' + caption + '](' + referencePath(item.id, fixed ? version : undefined, anchorId) + ')');
  }}>
    <label className="grid min-w-0 gap-1.5 font-medium">{t('refs.position')}
      <select className={field} value={anchorId} onChange={event => setAnchorId(event.target.value)}>
        <option value="">{t('refs.whole')}</option>
        {anchors.map((entry, i) => <option key={entry.id} value={entry.id}>
          {i + 1}{' · '}{t('refs.' + entry.kind)}{' · '}{entry.label || t('refs.untitled')}
        </option>)}
      </select>
    </label>
    <label className="grid min-w-0 gap-1.5 font-medium">{t('refs.caption')}
      <input required className={field} value={text} onChange={event => setAlias(event.target.value)} />
    </label>
    <button className="primary justify-self-end" disabled={!text.trim()}><Link2 size={15} />{t('refs.insert')}</button>
  </form>;
}

function Destination(props: TargetProps) {
  const { t } = useLanguage();
  const { item, expired } = props;
  const [fixed, setFixed] = useState('');
  const load = useCallback((before: number | null, signal: AbortSignal) => listRevisions(item.id, before, signal), [item.id]);
  const versions = useResults<RevisionSummary, number>(load, expired);
  const selected = fixed ? versions.items?.find(v => v.version === Number(fixed)) : versions.items?.[0];
  return <div className="grid gap-4">
    <div className="min-w-0 rounded-xl bg-sidebar p-3"><Path item={item} /></div>
    <div className="min-w-0">
      <label className="grid min-w-0 gap-1.5 font-medium">{t('refs.revision')}
        <select className={field} value={fixed} disabled={!versions.items} onChange={event => setFixed(event.target.value)}>
          <option value="">{t('refs.follow')}</option>
          {versions.items?.map(v => <option key={v.version} value={v.version}>
            {t('refs.version', { version: v.version })}{' · '}{v.title}
          </option>)}
        </select>
      </label>
      <ResultsStatus result={versions} />
    </div>
    {selected && <Address key={fixed} {...props} fixed={Boolean(fixed)} version={selected.version} title={selected.title} />}
  </div>;
}

export function LinkPicker({ expired, onClose, onInsert }: Props) {
  const { t } = useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [item, choose] = useState<Match>();
  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    modal.querySelector('input')?.focus();
    return () => modal.close();
  }, []);
  return <dialog ref={dialog} aria-labelledby="link-picker-title"
    onCancel={event => { event.preventDefault(); onClose(); }}
    onKeyDown={event => {
      event.stopPropagation();
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') event.preventDefault();
    }}
    className="m-auto max-h-[90vh] w-[min(33rem,94vw)] rounded-2xl border border-line bg-paper text-sm text-body shadow-xl backdrop:bg-scrim">
    <header className="flex items-center gap-3 border-b border-line px-5 py-3">
      {item ? <button type="button" className="p-1 text-accent" aria-label={t('refs.back')} onClick={() => choose(undefined)}>
        <ArrowLeft size={18} />
      </button> : <Link2 size={18} className="text-accent" />}
      <h2 id="link-picker-title" className="flex-1 text-base font-semibold text-ink">{t('refs.title')}</h2>
      <button type="button" aria-label={t('refs.close')} onClick={onClose} className="rounded-lg p-2 hover:bg-sidebar"><X size={18} /></button>
    </header>
    <div className="p-5">
      {item ? <Destination item={item} expired={expired} onInsert={onInsert} /> : <div onKeyDown={navigate}>
        <div className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 focus-within:border-accent">
          <Search size={16} className="shrink-0 text-muted" />
          <input autoFocus aria-label={t('refs.search')} placeholder={t('refs.search')} maxLength={titleLimit} value={query}
            className="min-w-0 flex-1 bg-transparent text-ink outline-hidden" onChange={event => setQuery(event.target.value)} />
        </div>
        <Results key={query} query={query} expired={expired} choose={choose} />
      </div>}
    </div>
  </dialog>;
}
