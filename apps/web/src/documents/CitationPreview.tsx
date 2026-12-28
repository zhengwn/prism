import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { BookOpen, X } from 'lucide-react';
import { snapshotPath, type Citation } from '@prism/contracts';
import { projectText } from '@prism/markdown';
import { agentLabel } from '@/agents/identity';
import { useLanguage } from '@/hooks/useLanguage';
import { readSource, SourceError } from '@/sources/api';
import { Attachments } from '@/sources/Attachments';
import { useSourceData } from '@/sources/useSourceData';

type Props = { citation: Citation; expired: () => void };

function Snapshot({ citation, expired, close, changed }: Props & { close: () => void; changed: boolean }) {
  const { t, language } = useLanguage();
  const { snapshot, sourceId, locator, quote } = citation;
  const modal = useRef<HTMLDialogElement>(null);
  const title = useId();
  const load = useCallback(async (signal: AbortSignal) => {
    const item = await readSource(sourceId, snapshot, signal);
    if (item.id !== sourceId || item.version !== snapshot) throw new SourceError('missing');
    return item;
  }, [sourceId, snapshot]);
  const { data, error, retry } = useSourceData(load, expired);
  useEffect(() => {
    const dialog = modal.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const position = data && quote ? data.text.indexOf(quote) : -1;
  const displayed = quote && projectText(quote);
  const projected = data && displayed?.includes('\n') ? projectText(data.text) : data?.text;
  const unique = quote && projected && displayed && position >= 0
    && projected.indexOf(displayed) === projected.lastIndexOf(displayed);
  return <dialog ref={modal} aria-labelledby={title} onCancel={event => { event.preventDefault(); close(); }}
    className="m-auto w-[min(38rem,94vw)] rounded-2xl border border-line bg-paper text-sm leading-6 text-body shadow-xl backdrop:bg-scrim">
    <div className="flex max-h-[86dvh] flex-col">
      <header className="flex items-center gap-3 border-b border-line px-5 py-3">
        <h2 id={title} className="min-w-0 flex-1 font-semibold text-ink wrap-anywhere">{t('reading.preview')}</h2>
        <button className="rounded-lg p-2 hover:bg-sidebar" aria-label={t('reading.close')} onClick={close}><X size={17} /></button>
      </header>
      <div className="min-h-0 space-y-4 overflow-auto p-5 wrap-anywhere">
        {changed && <p role="alert" className="text-warning">{t('evidence.changedQuote')}</p>}
        <p className="text-accent">{t('evidence.pinned', { locator, snapshot })}</p>
        {quote && <blockquote className="border-l-2 border-line pl-3 whitespace-pre-wrap">{quote}</blockquote>}
        {error ? <p role="alert" className="text-warning">{t('reading.unavailable')}{' '}
          <button className="underline" onClick={retry}>{t('auth.retry')}</button>
        </p> : !data ? <p role="status">{t('pages.loading')}</p> : <>
          <h3 className="text-lg font-semibold text-ink"><bdi>{data.title}</bdi></h3>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-lg bg-sidebar p-3 text-xs leading-5">
            <dt>{t('sources.author')}</dt><dd><bdi>{data.author || t('sources.unspecified')}</bdi></dd>
            <dt>{t('sources.published')}</dt><dd><bdi>{data.published || t('sources.unspecified')}</bdi></dd>
            <dt>{t('reading.collector')}</dt><dd>{data.agentName ? t('agents.author', { name: agentLabel(data.agentName, data.collectorId) }) : t('sources.owner')}</dd>
            <dt>{t('reading.time')}</dt><dd>{new Date(data.collectedAt).toLocaleString(language)}</dd>
            {data.url && <><dt>{t('sources.url')}</dt><dd><bdi dir="ltr">{data.url}</bdi></dd></>}
          </dl>
          <p>{t('reading.associations')}{' · '}{data.documents.length ? data.documents.map(item => item.title).join(' / ') :
            t('sources.noDocuments')}</p>
          {quote && !unique && <p className="text-warning">{t('reading.ambiguous')}</p>}
          {data.text ? <div tabIndex={0} className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-line p-3">
            {unique ? <>{data.text.slice(0, position)}<mark className="bg-selected text-accent"
              ref={mark => { mark?.scrollIntoView({ block: 'nearest' }); }}>{quote}</mark>{data.text.slice(position + quote.length)}</> :
              data.text}
          </div> : <p>{t('sources.noText')}</p>}
          <Attachments items={data.attachments} expired={expired} />
          <a className="block text-accent hover:underline" href={snapshotPath(sourceId, snapshot)}
            target="_blank" rel="noopener noreferrer">{t('reading.open')}</a>
        </>}
      </div>
    </div>
  </dialog>;
}

export function CitationPreview({ citation, expired }: Props) {
  const { t } = useLanguage();
  // A refresh may move another citation of the same snapshot into this slot.
  const [reviewing, setReviewing] = useState<Citation>();
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <button type="button" ref={trigger} aria-haspopup="dialog" className="ml-3 inline-flex items-center gap-1 text-accent hover:underline"
      onClick={() => setReviewing(citation)}><BookOpen size={14} />{t('reading.preview')}</button>
    {reviewing && <Snapshot citation={reviewing} expired={expired}
      changed={reviewing.sourceId !== citation.sourceId || reviewing.snapshot !== citation.snapshot ||
        reviewing.locator !== citation.locator || reviewing.quote !== citation.quote}
      close={() => {
        setReviewing(undefined);
        requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
      }} />}
  </>;
}
