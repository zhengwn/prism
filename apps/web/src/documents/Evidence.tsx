import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link2, Paperclip, Quote } from 'lucide-react';
import {
  snapshotPath, sourceLimits, type Attachment, type CitationRemoval, type DocumentSources, type LibraryPage, type SourceList,
} from '@prism/contracts';
import { projectText, sourceOffset } from '@prism/markdown';
import { useLanguage } from '@/hooks/useLanguage';
import { Attachments, FilePicker } from '@/sources/Attachments';
import { listSources, readSource, SourceError } from '@/sources/api';
import { useSourceData } from '@/sources/useSourceData';
import { linkedSources, RequestError } from './api';
import { CitationPreview } from './CitationPreview';
import type { EvidenceChange, EvidenceDraft, EvidenceInput, QuoteInput, useEvidenceDraft } from './useEvidenceDraft';

type Context = { page: LibraryPage; expired: () => void };
type Commit = (change: EvidenceChange) => void;

export function EvidenceHistory({ page, expired, actions }: Context & {
  actions?: { citation: (item: CitationRemoval) => ReactNode; attachment: (file: Attachment, name: string) => ReactNode };
}) {
  const { t } = useLanguage();
  return <>
    {page.citations?.length && <section className="mt-5 space-y-3 text-sm">
      <h3 className="font-medium text-ink">{t('evidence.citations')}</h3>
      {page.citations.map((citation, index) =>
        <blockquote key={citation.sourceId + ':' + citation.snapshot + ':' + index} className="border-l-2 border-line pl-4 leading-6">
          {citation.quote && <p className="whitespace-pre-wrap wrap-anywhere">{citation.quote}</p>}
          <a href={snapshotPath(citation.sourceId, citation.snapshot)} className="wrap-anywhere text-accent hover:underline">
            {t('evidence.pinned', { locator: citation.locator, snapshot: citation.snapshot })}
          </a>
          <CitationPreview citation={citation} expired={expired} />
          {actions?.citation({ index, expected: citation })}
        </blockquote>)}
    </section>}
    {page.attachments?.length && <section className="mt-5 text-sm">
      <h3 className="font-medium text-ink">{t('sources.attachments')}</h3>
      <Attachments items={page.attachments} expired={expired} {...(actions && { actions: actions.attachment })} />
    </section>}
  </>;
}

function Picker({ linked, save, expired }: { linked: DocumentSources; save: Commit; expired: () => void }) {
  const { t } = useLanguage();
  const [query, setQuery] = useState('');
  const [after, setAfter] = useState<string | null>(null);
  const [list, setList] = useState<SourceList>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void listSources(query, after, controller.signal).then(batch => {
        if (!controller.signal.aborted) setList(prev => !after || !prev ? batch : { ...batch, items: [...prev.items, ...batch.items] });
      }, error => {
        if (controller.signal.aborted) return;
        if (error instanceof SourceError && error.reason === 'expired') expired();
        setError(true);
      });
    }, query ? 150 : 0);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [query, after, expired]);
  const options = list?.items.filter(item => !linked.items.some(known => known.id === item.id));
  return <div className="space-y-2">
    <input className="w-full rounded-lg border border-line bg-paper p-2" value={query} placeholder={t('sources.find')}
      aria-label={t('sources.search')} onChange={e => {
        setQuery(e.target.value); setList(undefined); setAfter(null); setError(false);
      }} />
    {error ? <p role="alert" className="text-warning">{t('sources.loadFailed')}</p> : !options ?
      <p>{t('pages.loading')}</p> : !options.length && !list?.next && <p>{t('evidence.empty')}</p>}
    {options?.map(item => <button key={item.id} className="block w-full rounded-lg px-2 py-2 text-left hover:bg-selected"
      onClick={() => save({ sourceId: item.id, linked: true })}>
      <span className="block wrap-anywhere text-accent">{item.title}</span>
      <span className="block truncate text-xs text-muted">{item.url || item.author || item.id}</span>
    </button>)}
    {list?.next && <button className="text-accent" onClick={() => setAfter(list.next)}>{t('evidence.more')}</button>}
  </div>;
}

// Display LF across engines, including WebKit pastes that retain CR or CRLF.
// Keep an existing citation's original spelling until the user edits it.
function exactQuote(text: string, quote: string) {
  if (!quote.trim()) return;
  // A later verbatim match can fit the limit even when a projected CRLF match does not.
  if (text.includes(quote)) return quote;
  // Editing an existing citation keeps its old raw line endings in the draft.
  // Another snapshot can use different endings for exactly the same visible text.
  const projected = projectText(quote);
  if (!projected.includes('\n')) return;
  if (projected !== quote && text.includes(projected)) return projected;
  const index = projectText(text).indexOf(projected);
  if (index < 0) return;
  return text.slice(sourceOffset(text, index), sourceOffset(text, index + projected.length));
}

function QuoteForm({ input, expired, save, change }: {
  input: QuoteInput; save: Commit; expired: () => void; change: (input: QuoteInput) => void;
}) {
  const { t } = useLanguage();
  const { source, version, locator, quote } = input;
  const load = useCallback((signal: AbortSignal) => readSource(source.id, version, signal), [source.id, version]);
  const { data, error, retry } = useSourceData(load, expired);
  const ready = data?.id === source.id && data.version === version;
  const exact = ready && quote ? exactQuote(data.text, quote) : undefined;
  const tooLong = exact !== undefined && exact.length > sourceLimits.quote;
  const valid = !quote || (exact !== undefined && !tooLong);
  return <form className="space-y-3" onSubmit={event => {
    event.preventDefault();
    if (valid && ready && locator.trim()) save({
      citation: { sourceId: source.id, snapshot: version, locator, ...(exact && { quote: exact }) },
      ...(input.replace && { removeCitation: input.replace }),
    });
  }}>
    <p className="wrap-anywhere font-semibold">{ready ? data.title : source.title}</p>
    <label className="flex items-center gap-2">{t('evidence.version')}
      <input type="number" min={1} max={data?.currentVersion ?? source.version} required className="w-24 rounded-lg border border-line bg-paper px-2 py-1"
        value={version || ''} onChange={event => change({ ...input, version: Number(event.target.value) })} />
    </label>
    {ready ? <>
      <p className="max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg bg-paper p-3 leading-6">{data.text || t('sources.noText')}</p>
      <Attachments items={data.attachments} expired={expired} />
    </> : error ? <p role="alert" className="text-warning">{t('sources.' + error)}{' '}
      <button type="button" className="underline" onClick={retry}>{t('auth.retry')}</button>
    </p> : <p>{t('pages.loading')}</p>}
    <label className="block">{t('evidence.locator')}
      <input className="mt-1 w-full rounded-lg border border-line bg-paper p-2" required value={locator}
        maxLength={sourceLimits.locator} onChange={event => change({ ...input, locator: event.target.value })} />
    </label>
    {(quote || (ready && data.hasText)) && <label className="block">{t('evidence.quote')}
      <textarea className="mt-1 w-full rounded-lg border border-line bg-paper p-2" maxLength={sourceLimits.quote}
        value={projectText(quote)} onChange={event => change({ ...input, quote: projectText(event.target.value) })} />
    </label>}
    {ready && !valid && <p role="alert" className="text-warning">
      {tooLong ? t('evidence.quoteTooLong', { limit: sourceLimits.quote }) : t('evidence.mismatch')}
    </p>}
    <button className="primary" disabled={!valid || !ready || !locator.trim()}>
      {t(input.replace ? 'evidence.saveQuote' : 'evidence.add')}
    </button>
  </form>;
}

type EvidenceProps = Context & {
  refresh: () => void; editor: ReturnType<typeof useEvidenceDraft>;
};

export function Evidence({ page, expired, refresh, editor }: EvidenceProps) {
  const { t } = useLanguage();
  const [linked, setLinked] = useState<DocumentSources>();
  const [failed, setFailed] = useState<'load' | 'stale'>();
  const rereading = useRef(false);
  const { draft, cancel, retry, setDraft, submit } = editor;
  const input = draft?.input;
  const busy = draft?.status === 'sending';
  const unknown = draft?.status === 'unknown';
  const used = page.citations?.length ?? 0;
  const full = used >= sourceLimits.citations;
  const files = page.attachments?.length ?? 0;
  const excess = input?.kind === 'upload' && !input.replace && input.files.length + files > sourceLimits.files;
  const selected = input && 'replace' in input && input.replace;
  const resetOnConflict = input?.kind === 'unlink' || input?.kind === 'remove' || Boolean(selected);
  const form = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected && form.current) {
      form.current.focus({ preventScroll: true });
      form.current.scrollIntoView({ block: 'nearest' });
    }
  }, [selected]);

  // Fetch links after the page response, even when only the associations changed.
  // Starting both reads at refresh time would compare new links to the previous render.
  useEffect(() => {
    const controller = new AbortController();
    void linkedSources(page.id, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setLinked(result);
      if (result.baseVersion !== page.version) {
        // The page and links are separate reads. Retry once until they agree,
        // then let the reader choose when to retry a continuously changing page.
        if (rereading.current) setFailed('stale');
        else {
          rereading.current = true;
          refresh();
        }
      } else {
        rereading.current = false;
        setFailed(undefined);
      }
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof RequestError && error.reason === 'expired') expired();
      setFailed('load');
    });
    return () => controller.abort();
  }, [page, expired, refresh]);

  const changed = draft && (draft.baseVersion !== page.version || draft.status === 'conflict'
    || draft.status === 'stale_preview' || (input?.kind === 'picker' && draft.sourceVersion !== linked?.sourceVersion));
  const settled = linked && linked.baseVersion === page.version && !failed;
  const reviewed = settled && draft && (draft.baseVersion !== page.version || draft.sourceVersion !== linked.sourceVersion);

  function start(input: EvidenceInput) {
    if (!linked || draft) return;
    const next: EvidenceDraft = {
      input, id: page.id, baseVersion: page.version, sourceVersion: linked.sourceVersion, status: 'editing',
    };
    setDraft(next);
    return next;
  }
  function change(input: EvidenceInput) {
    if (draft) setDraft({ ...draft, input, status: 'editing' });
  }
  function save(value: EvidenceChange) {
    if (draft && settled && !changed && !busy && !unknown && !(full && 'citation' in value && !value.removeCitation)) submit(draft, value);
  }
  function remove(message: string, value: EvidenceChange) {
    if (!window.confirm(message)) return;
    const next = start({ kind: 'remove' });
    if (next) submit(next, value);
  }
  return <section className="mt-9 border-t border-line pt-5 text-sm" aria-label={t('evidence.heading')}>
    <h2 className="mb-1 font-semibold text-ink">{t('evidence.heading')}</h2>
    <p className={'mb-3 text-xs ' + (full ? 'text-warning' : 'text-muted')}>
      {t('evidence.usage', { used, limit: sourceLimits.citations })}{full && ' ' + t('evidence.full')}
    </p>
    {failed && <p role="alert" className="mb-3 text-warning">{t(failed === 'stale' ? 'evidence.stale' : 'sources.loadFailed')}{' '}
      <button className="underline" onClick={refresh}>{t('auth.retry')}</button>
    </p>}
    {busy ? <p role="status" className="mb-3 text-muted">{t('reading.saving')}</p> :
      unknown ? <p role="alert" className="mb-3 text-warning">{t('sources.unknown')}{' '}
        <button className="underline" onClick={retry}>{t('sources.retrySave')}</button>{' '}
        <button className="underline" onClick={() => { if (editor.leave()) refresh(); }}>{t('reading.abandon')}</button>
      </p> :
      changed ? <section className="mb-3 space-y-2 rounded-xl border border-line p-4">
        <p role="alert" className="text-warning">{resetOnConflict
          ? t(selected ? 'evidence.reselect' : 'evidence.stale')
          : t('reading.stale', { from: draft.baseVersion, to: page.version })}</p>
        {input?.kind === 'quote' && input.replace && <pre className="whitespace-pre-wrap wrap-anywhere">
          {input.locator + '\n' + input.quote}
        </pre>}
        <details>
          <summary className="cursor-pointer text-accent">{t('reading.review')}</summary>
          <h3 className="my-2 font-semibold text-ink wrap-anywhere"><bdi>{page.title}</bdi></h3>
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere leading-6">{page.markdown}</pre>
        </details>
        {reviewed && !resetOnConflict ? <button className="primary" onClick={() => setDraft({
          ...draft, baseVersion: page.version, sourceVersion: linked.sourceVersion, status: 'editing',
        })}>{t('reading.continue')}</button> : <button className="text-accent underline" onClick={() => {
          if (resetOnConflict) cancel();
          refresh();
        }}>{t('sources.reload')}</button>}
      </section> :
      draft?.status === 'invalid' && <p role="alert" className="mb-3 text-warning">{t('evidence.invalid')}</p>}
    <fieldset disabled={busy || unknown || Boolean(changed) || !settled || (full && input?.kind === 'quote' && !input.replace)}
      className="min-w-0 space-y-3">
      {linked?.baseVersion === page.version && linked.items.map(item => <div key={item.id} className="flex flex-wrap items-center gap-3">
        <a className="min-w-0 flex-1 wrap-anywhere text-accent hover:underline" href={'#source/' + item.id}>{item.title}</a>
        <button className="inline-flex items-center gap-1 text-accent disabled:opacity-50" disabled={full || Boolean(draft)}
          onClick={() => start({ kind: 'quote', source: item, version: item.version, locator: '', quote: '' })}>
          <Quote size={14} />{t('evidence.cite')}</button>
        <button className="text-muted hover:text-warning" disabled={Boolean(draft)} onClick={() => {
          if (!window.confirm(t('evidence.confirm', { title: item.title }))) return;
          const next = start({ kind: 'unlink' });
          if (next) submit(next, { linked: false, sourceId: item.id });
        }}>{t('evidence.unlink')}</button>
      </div>)}
      {input && input.kind !== 'unlink' && input.kind !== 'remove' ? <div ref={form} tabIndex={-1} className="space-y-3 rounded-xl bg-sidebar p-4">
        {input.kind === 'quote' && input.replace && <p className="text-muted">
          {t('evidence.editingQuote', { number: input.replace.index + 1 })}
        </p>}
        {input.kind === 'picker' ? linked && <Picker linked={linked} save={save} expired={expired} /> :
          input.kind === 'upload' ? <>
            {input.replace && <p className="wrap-anywhere text-muted">{t('evidence.replacing', { name: input.replace.name })}</p>}
            <FilePicker existing={input.replace ? 0 : files} single={!!input.replace} files={input.files}
              onChange={files => change({ ...input, files })} expired={expired} />
            {excess && !changed && !unknown && !busy && <p role="alert" className="text-warning">
              {t('evidence.excessFiles', sourceLimits)}
            </p>}
            <button className="primary" disabled={!input.files.length || excess}
              onClick={() => save({ files: input.files, ...(input.replace && { removeAttachmentIds: [input.replace.id] }) })}>
              {t(input.replace ? 'evidence.replace' : 'evidence.saveFiles')}
            </button>
          </> : <QuoteForm key={input.source.id} input={input} change={change} expired={expired} save={save} />}
      </div> : !input && <div className="flex flex-wrap gap-x-5 gap-y-2 text-accent">
        <a href={'#sources/new/' + page.id} className="hover:underline">{t('evidence.collect')}</a>
        <button className="inline-flex items-center gap-1" onClick={() => start({ kind: 'picker' })}>
          <Link2 size={15} />{t('evidence.link')}</button>
        {files >= sourceLimits.files ? <p className="text-muted">{t('evidence.filesFull', sourceLimits)}</p> :
          <button className="inline-flex items-center gap-1" onClick={() => start({ kind: 'upload', files: [] })}>
            <Paperclip size={15} />{t('evidence.attach')}</button>}
      </div>}
    </fieldset>
    {draft && !busy && !unknown && <button className="mt-3 text-muted hover:text-ink" onClick={cancel}>{t('pages.cancel')}</button>}
    <EvidenceHistory page={page} expired={expired} actions={{
      citation: item => {
        const { sourceId: id, snapshot: version, locator, quote } = item.expected;
        const label = { number: item.index + 1, locator };
        return <div className="flex flex-wrap gap-x-4">
          <button className="text-accent disabled:opacity-50" disabled={!!draft || !settled}
            aria-label={t('evidence.editQuoteName', label)} onClick={() => start({
              kind: 'quote', source: linked?.items.find(source => source.id === id) ?? { id, title: locator, version },
              version, locator, quote: quote ?? '', replace: item,
            })}>{t('evidence.editQuote')}</button>
          <button className="text-muted hover:text-warning disabled:opacity-50" disabled={!!draft || !settled}
            aria-label={t('evidence.removeQuoteName', label)} onClick={() =>
              remove(t('evidence.confirmQuote', label), { removeCitation: item })}>{t('evidence.removeQuote')}</button>
        </div>;
      },
      attachment: (file, name) => <>
        <button className="text-accent disabled:opacity-50" disabled={!!draft || !settled}
          aria-label={t('evidence.replaceName', { name })} onClick={() =>
            start({ kind: 'upload', files: [], replace: { id: file.id, name } })}>{t('evidence.replace')}</button>
        <button className="text-muted hover:text-warning disabled:opacity-50" disabled={!!draft || !settled}
          aria-label={t('evidence.removeFileName', { name })} onClick={() =>
            remove(t('evidence.confirmFile', { name }), { files: [], removeAttachmentIds: [file.id] })}>
          {t('evidence.removeFile')}
        </button>
      </>,
    }} />
  </section>;
}
