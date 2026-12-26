import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, FilePlus2, LockKeyhole } from 'lucide-react';
import {
  sourceLimits as limits, type LibraryPage, type SourceContent, type SourceView, type SourceWrite,
} from '@prism/contracts';
import { editText, projectText } from '@prism/markdown';
import { useLanguage } from '@/hooks/useLanguage';
import { Attachments, FilePicker } from './Attachments';
import { readOrigin, readSource, saveSource, uploadFile, uploadLimits } from './api';
import { useSourceData, writeProblem } from './useSourceData';

type Props = {
  id?: string;
  documentId?: string;
  expired: () => void;
  onDirty: (dirty: boolean) => void;
};
type Base = { source?: SourceView; document?: LibraryPage };
const field = 'mt-1.5 block w-full min-w-0 rounded-lg border border-line bg-paper px-3 py-2 font-normal text-ink';

export function SourceEditor({ id, documentId, expired, onDirty }: Props) {
  const { t } = useLanguage();
  const load = useCallback(async (signal: AbortSignal): Promise<Base> => {
    if (id) return { source: await readSource(id, undefined, signal) };
    if (documentId) return { document: await readOrigin(documentId, signal) };
    return {};
  }, [id, documentId]);
  const { data, error, retry } = useSourceData(load, expired);
  if (error) return <p role="alert" className="text-warning">{t('sources.' + error)}{' '}
    <button type="button" className="underline" onClick={retry}>{t('auth.retry')}</button>
  </p>;
  if (!data) return <p role="status" className="text-muted">{t('pages.loading')}</p>;
  return <SourceForm initial={data} load={load} expired={expired} onDirty={onDirty} />;
}

function SourceForm({ initial, load, expired, onDirty }: Pick<Props, 'expired' | 'onDirty'> & {
  initial: Base; load: (signal: AbortSignal) => Promise<Base>;
}) {
  const { t } = useLanguage();
  const [base, setBase] = useState(initial);
  const [draft, setDraft] = useState<SourceContent>(() => {
    const { title = '', url = '', author = '', published = '', text = '' } = initial.source ?? {};
    return { title, url, author, published, text };
  });
  const [files, setFiles] = useState<File[]>([]);
  const uploaded = useRef(new WeakMap<File, string>());
  const pending = useRef<AbortController | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ name: string; percent: number }>();
  const [problem, setProblem] = useState<ReturnType<typeof writeProblem> | 'uploadFailed' | 'reviewFailed'>();
  const [repeat, setRepeat] = useState<SourceWrite>();
  const [duplicate, setDuplicate] = useState<string>();
  const [review, setReview] = useState<Base>();
  const { source, document } = base;
  const large = new TextEncoder().encode(draft.text).length > limits.textBytes;
  const empty = !draft.url.trim() && !draft.text.trim() && !files.length && !source?.attachments.length;
  const tooMany = files.length + (source?.attachments.length ?? 0) > limits.files;
  const changed = problem === 'conflict' || problem === 'reviewFailed';
  const canSave = Boolean(draft.title.trim()) && !large && !tooMany && !empty && !busy && !changed;

  useEffect(() => () => {
    pending.current?.abort();
    onDirty(false);
  }, [onDirty]);

  function change(patch: Partial<SourceContent>) {
    setDirty(true);
    onDirty(true);
    setDraft(old => ({ ...old, ...patch }));
    setDuplicate(undefined);
    if (!changed) setProblem(undefined);
  }

  function leave(hash: string) {
    onDirty(false);
    window.location.hash = hash;
  }

  function cancel() {
    if ((dirty || repeat) && !window.confirm(t(repeat ? 'sources.abandon' : 'sources.discard'))) return;
    leave(source ? 'source/' + source.id : document ? 'doc/' + document.id : 'sources');
  }

  async function reviewLatest() {
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setProblem('conflict');
    try {
      const current = await load(controller.signal);
      if (!controller.signal.aborted) setReview(current);
    } catch (error) {
      if (controller.signal.aborted) return;
      writeProblem(error, expired);
      setProblem('reviewFailed');
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!canSave || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    onDirty(true);
    setProblem(undefined);
    setDuplicate(undefined);
    let input = repeat;
    try {
      if (!input) {
        const uploadIds: string[] = [];
        const config = files.length ? await uploadLimits(controller.signal) : undefined;
        for (const file of files) {
          let uploadId = uploaded.current.get(file);
          if (!uploadId) {
            setProgress({ name: file.name, percent: 0 });
            uploadId = await uploadFile(file, controller.signal, config, offset => {
              setProgress({ name: file.name, percent: Math.floor(100 * offset / (file.size || 1)) });
            });
            uploaded.current.set(file, uploadId);
          }
          uploadIds.push(uploadId);
        }
        setProgress(undefined);
        input = {
          ...draft, requestId: crypto.randomUUID(), baseVersion: source?.version ?? 0, uploadIds,
          ...(document && { documentId: document.id, documentVersion: document.version }),
        };
      }
      const receipt = await saveSource(source?.id, input, controller.signal);
      if (controller.signal.aborted) return;
      setRepeat(undefined);
      if (receipt.duplicate) setDuplicate(receipt.id);
      else leave('source/' + receipt.id);
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = writeProblem(error, expired);
      if (reason === 'missing') uploaded.current = new WeakMap();
      setRepeat(input && reason === 'unknown' ? input : undefined);
      setProblem(!input && reason === 'unknown' ? 'uploadFailed' : reason);
      if (reason === 'conflict') await reviewLatest();
    } finally {
      pending.current = null;
      setBusy(false);
      setProgress(undefined);
    }
  }

  function rebase(current: Base) {
    // Keep edited fields. Refresh untouched fields from the newer snapshot after explicit review.
    if (source && current.source) {
      const next = { ...draft };
      for (const key of Object.keys(next) as (keyof SourceContent)[]) {
        if (next[key] === source[key]) next[key] = current.source[key];
      }
      setDraft(next);
    }
    setBase(current);
    setReview(undefined);
    setProblem(undefined);
  }

  return <form onSubmit={save} noValidate className="min-w-0 space-y-5 text-sm">
    <h1 className="flex items-center gap-3 text-2xl font-bold tracking-tight text-ink">
      <FilePlus2 className="text-accent" size={22} />{t(source ? 'sources.append' : 'sources.new')}
    </h1>
    <p className="flex items-start gap-2 rounded-xl bg-sidebar p-4 leading-6 text-muted">
      <LockKeyhole className="mt-1 shrink-0" size={15} />
      <span className="min-w-0 wrap-anywhere">{document ? t('sources.copyHint', { title: document.title }) :
        source ? t('sources.appendHint', { version: source.version }) : t('sources.private')}</span>
    </p>
    <fieldset disabled={busy || Boolean(repeat)} className="min-w-0 space-y-4">
      <label className="block font-medium">{t('sources.title')}
        <input className={field} required maxLength={limits.title} value={draft.title}
          onChange={event => change({ title: event.target.value })} />
      </label>
      <label className="block font-medium">{t('sources.url')}
        <input type="url" dir="ltr" className={field} maxLength={limits.url} value={draft.url}
          onChange={event => change({ url: event.target.value })} />
      </label>
      <p className="text-xs leading-5 text-muted">{t('sources.noFetch')}</p>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="min-w-0 font-medium">{t('sources.author')}
          <input className={field} maxLength={limits.author} value={draft.author}
            onChange={event => change({ author: event.target.value })} />
        </label>
        <label className="min-w-0 font-medium">{t('sources.published')}
          <input className={field} maxLength={limits.published} value={draft.published}
            onChange={event => change({ published: event.target.value })} />
        </label>
      </div>
      <label className="block font-medium">{t('sources.text')}
        <textarea rows={9} className={field + ' resize-y leading-6'} value={projectText(draft.text)}
          onChange={event => change({ text: editText(draft.text, event.target.value) })} />
      </label>
      {source && source.attachments.length > 0 && <div className="rounded-lg bg-sidebar px-3 pt-3">
        <p className="text-xs text-muted">{t('sources.carried')}</p>
        <Attachments items={source.attachments} expired={expired} />
      </div>}
      <FilePicker files={files} existing={source?.attachments.length ?? 0}
        onChange={next => { setFiles(next); change({}); }} expired={expired} />
    </fieldset>
    {(empty || !draft.title.trim()) && <p className="text-xs leading-5 text-muted">{t('sources.minimum')}</p>}
    {large && <p role="alert" className="text-warning">{t('sources.textLarge')}</p>}
    {tooMany && <p role="alert" className="text-warning">{t('sources.excessFiles', limits)}</p>}
    {progress && <p role="status" className="wrap-anywhere text-accent">{t('sources.uploading', progress)}</p>}
    {problem && <p role="alert" className="text-warning">{t('sources.' + problem)}
      {problem === 'reviewFailed' && <button type="button" className="ml-2 underline" onClick={reviewLatest}>
        {t('auth.retry')}
      </button>}
    </p>}
    {duplicate && <p role="alert" className="text-warning">
      {t('sources.duplicate')}{' '}<a href={'#source/' + duplicate} target="_blank" rel="noopener noreferrer"
        className="text-accent underline">{t('sources.openExisting')}</a>
    </p>}
    {review && <section className="space-y-3 rounded-xl border border-line bg-sidebar p-4 wrap-anywhere">
      {review.source && <>
        <h2 className="font-semibold text-ink">{t('sources.latestReview', { version: review.source.version })}</h2>
        <p>{[review.source.title, review.source.author, review.source.published, review.source.url].filter(Boolean).join(' · ')}</p>
        <pre className="max-h-52 overflow-auto whitespace-pre-wrap text-xs leading-6">{review.source.text}</pre>
        <Attachments items={review.source.attachments} expired={expired} />
      </>}
      {review.document && <p>{t('sources.copyHint', { title: review.document.title })}</p>}
      <button type="button" className="text-accent underline" onClick={() => rebase(review)}>{t('sources.rebase')}</button>
    </section>}
    <div className="flex flex-wrap items-center justify-end gap-4 border-t border-line pt-5">
      <button type="button" className="py-2 text-muted" disabled={busy} onClick={cancel}>{t('pages.cancel')}</button>
      <button type="submit" disabled={!canSave} className="primary">
        <Check size={16} />{t(busy ? 'pages.saving' : repeat ? 'sources.retrySave' :
          source ? 'sources.saveSnapshot' : 'sources.save')}
      </button>
    </div>
  </form>;
}
