import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { FolderTree, Network, Search, SlidersHorizontal, X } from 'lucide-react';
import { metadataLimits, type Property, type SearchHit, type SearchRequest, type SearchTarget } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { readOrigin, readSource, SourceError } from '@/sources/api';
import { Results } from './Results';

type Target = SearchTarget & { title?: string };
type Picker = 'root' | 'related';
type Session = { expired: () => void };
export type SearchInput = {
  query: string;
  kind: 'all' | SearchTarget['kind'];
  strict: boolean;
  hybrid: boolean;
  root: Target | null;
  related: Target | null;
  tag: string;
  name: string;
  state: Property['state'] | '';
  value: string;
};

const empty: SearchInput = {
  query: '', kind: 'all', strict: false, hybrid: false, root: null, related: null, tag: '', name: '', state: '', value: '',
};
const states = ['value', 'unset', 'unverified', 'not_applicable'] as const;
const field = 'mt-1 block min-w-0 w-full rounded-lg border border-line bg-paper px-3 py-2 text-ink disabled:opacity-60';

function targetRef({ kind, id }: Target): SearchTarget {
  return { kind, id };
}

// A fresh selection asks for the current title even when the ID has not changed.
// Keep this separate from the submitted request so retrying a title preserves pagination.
function refreshTargets(input: SearchInput): SearchInput {
  return { ...input, root: input.root && targetRef(input.root), related: input.related && targetRef(input.related) };
}

function parameters(input: SearchInput): SearchRequest {
  const query = input.query.trim();
  const documents = input.kind !== 'source';
  const name = input.name.trim();
  const value = input.value.trim();
  return {
    ...(query && { query }), mode: !input.strict && input.hybrid && query ? 'hybrid' : 'text',
    ...(input.strict && { strict: true }),
    ...(input.kind !== 'all' && { kind: input.kind }),
    ...(input.related && { related: targetRef(input.related) }),
    ...(documents && input.root && { rootId: input.root.id }),
    ...(documents && input.tag.trim() && { tag: input.tag.trim() }),
    ...(documents && name && { property: {
      name, ...(input.state && { state: input.state }), ...(value && (!input.state || input.state === 'value') && { value }),
    } }),
  };
}

export function TargetPicker({ mode, expired, choose, close }: Session & {
  mode: Picker; choose: (target: SearchHit) => void; close: () => void;
}) {
  const { t } = useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const request = useMemo<SearchRequest>(() => ({
    ...(mode === 'root' && { kind: 'document' }), query: query.trim(), mode: 'text', strict: true,
  }), [mode, query]);
  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    modal.querySelector('input')?.focus();
    return () => modal.close();
  }, []);
  return <dialog ref={dialog} aria-labelledby="search-picker-title"
    onCancel={event => { event.preventDefault(); close(); }}
    className="m-auto w-[min(34rem,94vw)] rounded-2xl border border-line bg-paper text-sm text-body shadow-xl backdrop:bg-scrim">
    <div className="flex max-h-[86dvh] flex-col">
      <header className="border-b border-line p-4">
        <div className="mb-3 flex items-center justify-between">
          <h2 id="search-picker-title" className="font-semibold text-ink">{t('search.pick.' + mode)}</h2>
          <button type="button" aria-label={t('search.close')} className="rounded-lg p-2 hover:bg-sidebar" onClick={close}>
            <X size={16} />
          </button>
        </div>
        <input type="search" autoComplete="off" spellCheck={false} maxLength={200} value={query} onChange={e => setQuery(e.target.value)}
          aria-label={t('search.findTarget')} placeholder={t('search.findTarget')} className={field} />
      </header>
      <div className="min-h-0 overflow-auto p-3">
        <Results key={query} request={request} expired={expired} choose={choose} />
      </div>
    </div>
  </dialog>;
}

function Selected({ target, mode, clear, expired }: Session & {
  target: Target; mode: Picker; clear: () => void;
}) {
  const { t } = useLanguage();
  const [loaded, setLoaded] = useState<{ target: Target; title?: string }>();
  const current = loaded?.target === target ? loaded : undefined;
  const document = target.kind === 'document';
  useEffect(() => {
    if (target.title || current) return;
    const controller = new AbortController();
    const request = document ? readOrigin(target.id, controller.signal) : readSource(target.id, undefined, controller.signal);
    void request.then(item => {
      if (!controller.signal.aborted) setLoaded({ target, title: item.title });
    }, reason => {
      if (controller.signal.aborted) return;
      if (reason instanceof SourceError && reason.reason === 'expired') expired();
      else setLoaded({ target });
    });
    return () => controller.abort();
  }, [document, target, current, expired]);
  const Icon = mode === 'root' ? FolderTree : Network;
  return <div className="inline-flex max-w-full items-center gap-2 rounded-lg bg-selected py-1 pl-3 pr-1 text-xs text-accent">
    <Icon size={14} className="shrink-0" />
    <span className="min-w-0 wrap-anywhere" aria-live="polite">{t('search.filter.' + mode)}{' · '}
      {current && !current.title ? <>
        <span className="text-warning">{t('search.titleUnavailable')}</span>{' '}
        <button type="button" className="underline" aria-label={t('search.retryTitle.' + mode)}
          onClick={() => setLoaded(undefined)}>{t('auth.retry')}</button>
      </> : <a href={(document ? '#doc/' : '#source/') + target.id} className="font-semibold hover:underline">
        <bdi>{target.title || current?.title || t('pages.loading')}</bdi>
      </a>}
    </span>
    <button type="button" className="shrink-0 rounded-md p-1 hover:bg-paper"
      aria-label={t('search.clear.' + mode)} onClick={clear}><X size={14} /></button>
  </div>;
}

type Props = Session & {
  route: string;
  previous: SearchInput | undefined;
  remember: (input: SearchInput | undefined) => void;
};

export function SearchPage({ route, previous, remember, expired }: Props) {
  const { t } = useLanguage();
  const [, kind, id] = route.split('/');
  const linked = route !== 'search';
  const [input, setInput] = useState<SearchInput>(() => id && (kind === 'document' || kind === 'source')
    ? { ...empty, related: { kind, id } } : previous ?? empty);
  const [submitted, setSubmitted] = useState<SearchRequest | undefined>(() => linked || previous ? parameters(input) : undefined);
  const [attempt, setAttempt] = useState(0);
  const [filters, setFilters] = useState(Boolean(input.root || input.name || input.tag));
  const [picker, setPicker] = useState<Picker>();
  const sources = input.kind === 'source';
  const documentFilters = Boolean(input.root || input.name.trim() || input.tag.trim());
  const semantic = !input.strict && input.hybrid && Boolean(input.query.trim());

  function change(patch: Partial<SearchInput>) {
    setInput(old => ({ ...old, ...patch }));
    setSubmitted(undefined);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const selection = refreshTargets(input);
    setInput(selection);
    setSubmitted(parameters(selection));
    setAttempt(n => n + 1);
    if (!linked) remember(selection);
  }

  function reset() {
    remember(undefined);
    setInput(empty);
    setSubmitted(undefined);
    setFilters(false);
    if (linked) location.hash = 'search';
  }

  return <>
    <h1 className="mb-6 text-3xl font-bold tracking-tight text-ink">{t(linked ? 'search.related' : 'search.title')}</h1>
    <form role="search" onSubmit={submit} autoComplete="off" spellCheck={false} className="mb-8 min-w-0 space-y-4 text-sm">
      <div className="flex items-stretch gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2 rounded-xl border border-line px-3 py-2.5 focus-within:border-accent">
          <Search size={17} className="shrink-0 text-muted" />
          <input type="search" autoFocus className="min-w-0 flex-1 bg-transparent text-ink outline-hidden"
            aria-label={t('search.query')} placeholder={t('search.prompt')} maxLength={200} value={input.query}
            onChange={event => change({ query: event.target.value })} />
        </div>
        <button type="submit" className="primary shrink-0">{t('search.submit')}</button>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="group" aria-label={t('search.kind')} className="flex gap-1 rounded-lg bg-sidebar p-1">
          {(['all', 'document', 'source'] as const).map(value =>
            <button key={value} type="button" aria-pressed={input.kind === value}
              onClick={() => { if (input.kind !== value) change({ kind: value }); }}
              className="rounded-md px-3 py-1.5 text-muted aria-pressed:bg-paper aria-pressed:font-medium aria-pressed:text-accent">
              {t('search.' + value)}
            </button>)}
        </div>
        <div className="flex items-center gap-4">
          <button type="button" aria-expanded={filters} aria-controls="search-filters"
            className="inline-flex items-center gap-1.5 py-1 text-muted hover:text-accent aria-expanded:text-accent"
            onClick={() => setFilters(!filters)}><SlidersHorizontal size={15} />{t('search.filters')}</button>
          <button type="button" className="py-1 text-muted hover:text-accent" onClick={reset}>{t('search.reset')}</button>
        </div>
      </div>
      <div id="search-filters" hidden={!filters} className="rounded-xl border border-line bg-sidebar p-4">
        <div className="flex flex-wrap gap-3">
          {(['root', 'related'] as const).map(mode =>
            <button key={mode} type="button" className="rounded-lg border border-line bg-paper px-3 py-2 hover:text-accent disabled:opacity-50"
              disabled={mode === 'root' ? sources : linked} onClick={() => setPicker(mode)}>
              {t('search.pick.' + mode)}
            </button>)}
        </div>
        <p className="mt-2 text-xs leading-5 text-muted">{t('search.scopeHint')}</p>
        <fieldset className="mt-4 grid min-w-0 gap-3 sm:grid-cols-2" disabled={sources}>
          <label>{t('search.tag')}
            <input className={field} maxLength={metadataLimits.tag} value={input.tag}
              onChange={e => change({ tag: e.target.value })} />
          </label>
          <label>{t('search.property')}
            <input className={field} maxLength={metadataLimits.name} value={input.name}
              onChange={e => change({ name: e.target.value })} />
          </label>
          <label>{t('search.state')}
            <select className={field} value={input.state} disabled={!input.name.trim()}
              onChange={e => change({ state: states.find(state => state === e.target.value) ?? '' })}>
              <option value="">{t('search.any')}</option>
              {states.map(state => <option key={state} value={state}>{t('metadata.' + state)}</option>)}
            </select>
          </label>
          <label>{t('search.value')}
            <input className={field} maxLength={metadataLimits.value} value={input.value}
              disabled={!input.name.trim() || Boolean(input.state && input.state !== 'value')}
              onChange={e => change({ value: e.target.value })} />
          </label>
        </fieldset>
        <p className="mt-2 text-xs leading-5 text-muted">{t('search.propertyHint')}</p>
      </div>
      {(input.root || input.related) && <div className="flex flex-wrap gap-2">
        {input.root && !sources && <Selected key={input.root.id} target={input.root} mode="root" expired={expired}
          clear={() => change({ root: null })} />}
        {input.related && <Selected key={'related-' + input.related.id} target={input.related} mode="related" expired={expired}
          clear={() => linked ? reset() : change({ related: null })} />}
      </div>}
      {documentFilters && <p className="text-xs text-muted">{t(sources ? 'search.paused' : 'search.documentsOnly')}</p>}
      {!filters && !sources && (input.name.trim() || input.tag.trim()) && (
        <div className="flex flex-wrap gap-2 text-xs text-accent">
          {input.tag.trim() && <span className="rounded-lg bg-selected px-3 py-2 wrap-anywhere">
            {t('search.tag')}{' · '}<bdi>{input.tag.trim()}</bdi>
          </span>}
          {input.name.trim() && <span className="rounded-lg bg-selected px-3 py-2 wrap-anywhere">
            {t('search.field.property')}{' · '}<bdi>{input.name.trim()}</bdi>
            {input.state && ' · ' + t('metadata.' + input.state)}
            {(!input.state || input.state === 'value') && input.value.trim() && <> · <bdi>{input.value.trim()}</bdi></>}
          </span>}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <label className="flex items-center gap-2">
          <input type="checkbox" className="accent-accent" checked={input.strict}
            onChange={e => change({ strict: e.target.checked, hybrid: false })} />
          {t('search.strict')}
        </label>
        <label className="flex items-center gap-2 has-disabled:text-muted">
          <input type="checkbox" className="accent-accent" checked={semantic} disabled={input.strict || !input.query.trim()}
            onChange={e => change({ hybrid: e.target.checked })} />
          {t('search.hybrid')}
        </label>
      </div>
      {input.strict && <p className="text-xs leading-5 text-muted">{t('search.strictHint')}</p>}
      {semantic && <p className="text-xs leading-5 text-muted">{t('search.hybridHint')}</p>}
    </form>
    {submitted ? <Results key={attempt} request={submitted} expired={expired} onRetry={() => setInput(refreshTargets)} /> :
      !input.strict && <p className="border-t border-line pt-5 text-sm leading-6 text-muted">{t('search.hint')}</p>}
    {picker && <TargetPicker mode={picker} expired={expired} close={() => setPicker(undefined)}
      choose={({ kind, id, title }) => {
        change(picker === 'root' ? { root: { kind, id, title } } : { related: { kind, id, title } });
        setPicker(undefined);
      }} />}
  </>;
}
