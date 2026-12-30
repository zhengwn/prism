import { useRef, useState } from 'react';
import { Check, Code2, Eye, Link2, PenLine } from 'lucide-react';
import { insertMarkdownLink, projectText, sourceOffset } from '@prism/markdown';
import { markdownBytes, metadataFields, titleLimit, type LibraryPage, type PageWrite } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { useSourceText } from '@/hooks/useSourceText';
import { Preview } from './Markdown';
import { RevisionInfo } from './RevisionInfo';
import { VisualEditor } from './VisualEditor';
import { linkPosition, type LinkSelection } from './visualText';
import { LinkPicker } from './LinkPicker';
import { Metadata, MetadataEditor } from './Metadata';
import type { ChooseTemplate } from './Templates';

export type Draft = PageWrite & { base?: LibraryPage; problem?: 'saveFailed' | 'invalid' | 'duplicate' };

type Props = {
  draft: Draft;
  latest: LibraryPage | undefined;
  username: string;
  busy: boolean;
  change: (value: Draft) => void;
  save: () => void;
  cancel: () => void;
  expired: () => void;
  chooseTemplate: ChooseTemplate;
};

function Rebase({ draft, latest, busy, change }: Pick<Props, 'draft' | 'busy' | 'change'> & { latest: LibraryPage }) {
  const { t } = useLanguage();
  const [choice, setChoice] = useState<'mine' | 'latest'>();
  const base = draft.base;
  const merged = metadataFields(draft);
  let conflict = false;
  for (const key of ['tags', 'properties', 'template'] as const) {
    // Saved versions omit empty collections and trim property names and values.
    const local = JSON.stringify(key === 'properties' ? draft.properties?.map(item => ({
      ...item, name: item.name.trim(), ...(item.state === 'value' && { value: item.value.trim() }),
    })) ?? [] : draft[key] ?? []);
    const remote = JSON.stringify(latest[key] ?? []);
    if (!base || local === remote) continue;
    const was = JSON.stringify(base[key] ?? []);
    if (was !== local && was !== remote) conflict = true;
    if (was === local || (was !== remote && choice === 'latest')) {
      delete merged[key];
      if (latest[key]) Object.assign(merged, { [key]: latest[key] });
      // Omitting cleared properties would reapply defaults when the local template changed.
      else if (key === 'properties') merged.properties = [];
    }
  }
  return <>
    {conflict && <fieldset className="w-full">
      <legend className="mb-2 font-medium text-warning">{t('pages.metadataConflict')}</legend>
      {(['mine', 'latest'] as const).map(option => <label key={option} className="mr-4 inline-flex items-center gap-2">
        <input type="radio" name="resolve" checked={choice === option} onChange={() => setChoice(option)} />
        {t('pages.' + option)}
      </label>)}
    </fieldset>}
    <button disabled={busy || (conflict && !choice)} className="text-accent disabled:opacity-50" onClick={() => change({
      ...merged, title: draft.title.trim() === base?.title ? latest.title : draft.title,
      markdown: draft.markdown === base?.markdown ? latest.markdown : draft.markdown,
      base: latest, requestId: crypto.randomUUID(), baseVersion: latest.version,
    })}>{t('pages.rebase')}</button>
  </>;
}

export function Editor({ draft, latest, username, busy, change, save, cancel, expired, chooseTemplate }: Props) {
  const { t } = useLanguage();
  const [mode, setMode] = useState<'visual' | 'source' | 'preview'>('visual');
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [link, setLink] = useState<LinkSelection>();
  const [invalidLink, setInvalidLink] = useState(false);
  const [joinWarning, setJoinWarning] = useState(false);
  const { markdown, title } = draft;
  const tooLarge = new TextEncoder().encode(markdown).length > markdownBytes;
  const canSave = !busy && !latest && !tooLarge && Boolean(title.trim());
  function editSource(start: number, end: number, reason?: 'join') {
    setJoinWarning(reason === 'join');
    setMode('source');
    window.requestAnimationFrame(() => {
      const field = textarea.current;
      if (!field) return;
      field.focus();
      field.setSelectionRange(projectText(markdown.slice(0, start)).length, projectText(markdown.slice(0, end)).length);
    });
  }
  function update(patch: Partial<PageWrite>) {
    setInvalidLink(false);
    if (patch.markdown !== undefined) setJoinWarning(false);
    const updated = { ...draft, ...patch };
    if (draft.problem) {
      delete updated.problem;
      // A changed payload is a new operation. Unchanged retries reuse the original ID.
      if (draft.baseVersion !== 0) updated.requestId = crypto.randomUUID();
    }
    change(updated);
  }
  const body = useSourceText(markdown, (next, event) => {
    const { value, selectionEnd } = event.currentTarget;
    update({ markdown: next });
    if (selectionEnd >= 2 && value.slice(selectionEnd - 2, selectionEnd) === '[['
        && event.nativeEvent instanceof InputEvent && !event.nativeEvent.isComposing
        && event.nativeEvent.inputType === 'insertText') {
      const end = sourceOffset(next, selectionEnd);
      setLink({ start: end - 2, end });
    }
  });
  function insertLink(caption: string, href: string) {
    if (!link) return;
    setLink(undefined);
    const { replacement } = link;
    const label = replacement ? replacement.open + caption + replacement.close : caption;
    const text = '[' + label + '](' + href + ')';
    const source = replacement?.source ?? markdown;
    // Apply the same boundary rule to the toolbar, typed brackets and selections.
    const position = linkPosition(source, link);
    let next: string | undefined;
    try {
      next = insertMarkdownLink(source, position, text);
    } catch {
      next = undefined;
    }
    if (next === undefined) {
      setInvalidLink(true);
      return;
    }
    update({ markdown: next });
    if (mode === 'source') window.requestAnimationFrame(() => {
      const caret = projectText(next.slice(0, position.start + (position.gap?.length ?? 0) + text.length)).length;
      textarea.current?.focus();
      textarea.current?.setSelectionRange(caret, caret);
    });
  }
  return (
    <section onKeyDown={event => {
      if (event.target instanceof Element && event.target.closest('dialog')) return;
      if (!event.nativeEvent.isComposing && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (canSave) save();
      }
    }}>
      <div className="mb-7 flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex flex-wrap gap-1 rounded-lg bg-sidebar p-1" role="group" aria-label={t('pages.mode')}>
          {(['visual', 'source', 'preview'] as const).map(item => (
            <button key={item} onClick={() => { setJoinWarning(false); setMode(item); }} aria-pressed={mode === item}
              className="flex items-center gap-1.5 rounded-md px-2 py-1.5 text-muted aria-pressed:bg-paper aria-pressed:text-accent">
              {item === 'visual' ? <PenLine size={15} /> : item === 'preview' ? <Eye size={15} /> : <Code2 size={15} />}
              {t('pages.' + item)}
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
      {link && <LinkPicker onClose={() => setLink(undefined)} onInsert={insertLink} expired={expired} />}
      {invalidLink && <p className="mb-3 text-sm text-warning" role="alert">{t('pages.invalidLink')}</p>}
      {latest && (
        <div className="mb-5 rounded-xl border border-line bg-sidebar p-5 text-sm">
          <h2 role="alert" className="mb-2 font-semibold text-warning">
            {t(draft.baseVersion ? 'pages.conflict' : 'pages.foundCreation', { version: latest.version })}
          </h2>
          <p className="mb-4 leading-6">{t('pages.compareHint')}</p>
          <div className="grid gap-3 lg:grid-cols-2 lg:gap-y-2">
            {[latest, draft].map((version, index) => (
              <div key={index} className="grid min-w-0 gap-y-2 rounded-lg border border-line bg-paper p-3 lg:row-span-3 lg:grid-rows-subgrid">
                <div className="text-xs leading-5 text-muted">
                  <h3 className="font-medium text-ink">{t(index ? 'pages.mine' : 'pages.latest')}</h3>
                  <p className="wrap-anywhere">{index
                    ? draft.baseVersion > 0 && t('pages.basedOn', { version: draft.baseVersion })
                    : <RevisionInfo page={latest} username={username} />}</p>
                </div>
                <strong className="min-w-0 wrap-anywhere">{version.title}</strong>
                <Metadata value={version} />
                <pre className="max-h-56 overflow-auto whitespace-pre-wrap wrap-break-word text-xs leading-6">{version.markdown}</pre>
              </div>
            ))}
          </div>
          <div className="mt-4 flex flex-wrap gap-5">
            <Rebase key={latest.version} draft={draft} latest={latest} busy={busy} change={change} />
            <button disabled={busy} className="text-muted" onClick={cancel}>{t('pages.useLatest')}</button>
          </div>
        </div>
      )}
      {(draft.problem || tooLarge) && <p role="alert" className="mb-4 text-sm text-warning">
        {t(tooLarge ? 'pages.large' : 'pages.' + draft.problem)}
      </p>}
      {mode === 'preview' ? <>
        <h1 className="mb-8 wrap-break-word text-4xl font-bold text-ink">{title || t('pages.untitled')}</h1>
        <Metadata value={draft} />
        <Preview source={markdown} />
      </> : <>
        <input autoFocus aria-label={t('pages.title')} placeholder={t('pages.untitled')} maxLength={titleLimit}
          className="mb-6 w-full border-b border-line bg-transparent pb-5 text-3xl font-bold tracking-tight text-ink outline-hidden placeholder:text-muted focus:border-accent"
          value={title} disabled={busy} onChange={event => update({ title: event.target.value })} />
        <MetadataEditor value={draft} update={update} busy={busy} chooseTemplate={chooseTemplate} />
        {mode === 'visual' ? <VisualEditor value={markdown} busy={busy} source={editSource} link={setLink}
          update={text => update({ markdown: text })} /> : <>
        {joinWarning && <p role="status" className="mb-3 text-sm text-warning">{t('visual.joinWarning')}</p>}
        <button type="button" disabled={busy} className="mb-3 flex items-center gap-1.5 text-sm text-accent"
          onMouseDown={event => event.preventDefault()} onClick={() => {
            const field = textarea.current;
            if (field) setLink({ start: sourceOffset(markdown, field.selectionStart), end: sourceOffset(markdown, field.selectionEnd) });
          }}><Link2 size={15} />{t('refs.title')}</button>
        <textarea ref={textarea} aria-label={t('pages.body')} placeholder={t('pages.placeholder')}
          className="min-h-[48vh] w-full resize-y rounded-lg bg-transparent p-1 font-mono text-[15px] leading-7 text-ink placeholder:text-muted"
          onKeyDownCapture={event => {
            // A held key can follow focus from the visual editor into the source.
            // A fresh press after keyup has repeat=false and may edit normally.
            if (joinWarning && event.repeat && !event.nativeEvent.isComposing
                && (event.key === 'Backspace' || event.key === 'Delete')) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
          disabled={busy} {...body} />
        </>}
      </>}
    </section>
  );
}
