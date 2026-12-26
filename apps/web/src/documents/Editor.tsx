import { useState } from 'react';
import { Check, Code2, Eye } from 'lucide-react';
import { markdownBytes, titleLimit, type LibraryPage, type PageWrite } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { Preview } from './Markdown';

export type Draft = PageWrite & { latest?: LibraryPage; problem?: string };

type Props = {
  draft: Draft;
  busy: boolean;
  change: (value: Draft) => void;
  save: () => void;
  cancel: () => void;
};

export function Editor({ draft, busy, change, save, cancel }: Props) {
  const { t } = useLanguage();
  const [preview, setPreview] = useState(false);
  const { latest, markdown, title } = draft;
  const tooLarge = new TextEncoder().encode(markdown).length > markdownBytes;
  const canSave = !busy && !latest && !tooLarge && Boolean(title.trim());
  function update(patch: Partial<PageWrite>) {
    const updated = { ...draft, ...patch };
    if (draft.problem) {
      delete updated.problem;
      // A changed payload is a new operation. Unchanged retries reuse the original ID.
      updated.requestId = crypto.randomUUID();
    }
    change(updated);
  }
  return (
    <section onKeyDown={event => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (canSave) save();
      }
    }}>
      <div className="mb-7 flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex gap-1 rounded-lg bg-sidebar p-1" role="group" aria-label={t('pages.mode')}>
          {[false, true].map(show => (
            <button key={String(show)} onClick={() => setPreview(show)} aria-pressed={preview === show}
              className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-muted aria-pressed:bg-paper aria-pressed:text-accent">
              {show ? <Eye size={15} /> : <Code2 size={15} />}{t(show ? 'pages.preview' : 'pages.source')}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-3">
          <button onClick={cancel} disabled={busy} className="px-2 py-2 text-muted hover:text-ink">{t('pages.cancel')}</button>
          <button onClick={save} disabled={!canSave} className="primary">
            <Check size={16} />{t(busy ? 'pages.saving' : 'pages.save')}
          </button>
        </div>
      </div>
      {latest && (
        <div className="mb-5 rounded-xl border border-line bg-sidebar p-5 text-sm">
          <h2 role="alert" className="mb-2 font-semibold text-warning">{t('pages.conflict', { version: latest.version })}</h2>
          <p className="mb-4 leading-6">{t('pages.compareHint')}</p>
          <div className="grid gap-3 lg:grid-cols-2">
            {[latest, draft].map((version, index) => (
              <div key={index} className="min-w-0 rounded-lg border border-line bg-paper p-3">
                <div className="text-xs text-muted">{t(index ? 'pages.mine' : 'pages.latest')}</div>
                <strong className="my-2 block wrap-break-word">{version.title}</strong>
                <pre className="max-h-56 overflow-auto whitespace-pre-wrap wrap-break-word text-xs leading-6">{version.markdown}</pre>
              </div>
            ))}
          </div>
          <div className="mt-4 flex flex-wrap gap-5">
            <button className="text-accent" onClick={() => change({
              title, markdown, requestId: crypto.randomUUID(), baseVersion: latest.version,
            })}>{t('pages.rebase')}</button>
            <button className="text-muted" onClick={cancel}>{t('pages.useLatest')}</button>
          </div>
        </div>
      )}
      {(draft.problem || tooLarge) && <p role="alert" className="mb-4 text-sm text-warning">
        {t(tooLarge ? 'pages.large' : 'pages.' + draft.problem)}
      </p>}
      {preview ? <>
        <h1 className="mb-8 wrap-break-word text-4xl font-bold text-ink">{title || t('pages.untitled')}</h1>
        <Preview source={markdown} />
      </> : <>
        <input autoFocus aria-label={t('pages.title')} placeholder={t('pages.untitled')} maxLength={titleLimit}
          className="mb-6 w-full border-b border-line bg-transparent pb-5 text-3xl font-bold tracking-tight text-ink outline-hidden placeholder:text-muted focus:border-accent"
          value={title} disabled={busy} onChange={event => update({ title: event.target.value })} />
        <textarea aria-label={t('pages.body')} placeholder={t('pages.placeholder')}
          className="min-h-[48vh] w-full resize-y rounded-lg bg-transparent p-1 font-mono text-[15px] leading-7 text-ink placeholder:text-muted"
          disabled={busy} value={markdown} onChange={event => {
            const text = event.target.value;
            update({ markdown: markdown.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text });
          }} />
      </>}
    </section>
  );
}
