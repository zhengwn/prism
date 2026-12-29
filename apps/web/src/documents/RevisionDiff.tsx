import { useMemo, useState } from 'react';
import type { LibraryPage } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { EvidenceHistory } from './Evidence';
import { Metadata } from './Metadata';
import { diffMarkdown, rawLines, type SourceBlock } from './diff';

function sourceLine(raw: string, t: ReturnType<typeof useLanguage>['t'], continues = false) {
  const ending = raw.match(/(?:\r\n?|\n)$/)?.[0] ?? '';
  const marker = continues ? 'continued' : ending === '\r\n' ? 'crlf'
    : ending === '\r' ? 'cr' : ending === '\n' ? 'lf' : 'noBreak';
  return <code className="whitespace-pre-wrap wrap-anywhere">
    <bdi>{raw.slice(0, raw.length - ending.length)}</bdi>
    <span className="ml-2 select-none font-sans text-[11px] text-muted">{t('diff.' + marker)}</span>
  </code>;
}

function SourcePages({ label, pages }: { label: string; pages: SourceBlock[] }) {
  const { t } = useLanguage();
  const [index, setIndex] = useState(0);
  const block = pages[index];
  return <section aria-label={label} className="min-w-0 rounded-lg border border-line p-3">
    <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
      <strong className="text-ink">{label}</strong>
      {pages.length > 1 && <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={!index} className="py-1 text-accent disabled:text-muted"
          onClick={() => setIndex(index - 1)}>{t('diff.previous')}</button>
        <label>
          <input type="number" aria-label={t('diff.block', { label })} className="w-16 rounded border border-line bg-paper p-1"
            value={index + 1} min={1} max={pages.length} onChange={event => {
              const n = event.target.valueAsNumber;
              if (Number.isInteger(n) && n >= 1 && n <= pages.length) setIndex(n - 1);
            }} />
          {' / '}{pages.length}
        </label>
        <button type="button" disabled={index + 1 >= pages.length} className="py-1 text-accent disabled:text-muted"
          onClick={() => setIndex(index + 1)}>{t('diff.next')}</button>
      </div>}
    </div>
    {block ? <ol key={index} start={block.firstLine} className="max-h-72 list-decimal overflow-auto pl-14 text-xs leading-6 marker:text-muted">
      {rawLines(block.source).map((raw, i) =>
        <li key={i}>{sourceLine(raw, t, block.continues && !/[\r\n]$/.test(raw))}</li>)}
    </ol> : <p className="text-muted">{t('pages.emptyBody')}</p>}
  </section>;
}

export function RevisionDiff({ before, after, expired }: { before: LibraryPage; after: LibraryPage; expired: () => void }) {
  const { t } = useLanguage();
  const diff = useMemo(() => diffMarkdown(before.markdown, after.markdown), [before.markdown, after.markdown]);
  const from = t('diff.before', { version: before.version });
  const to = t('diff.after', { version: after.version });
  return <section aria-label={t('diff.label')} className="min-w-0 space-y-3 text-sm">
    <dl className="grid gap-3 sm:grid-cols-2">
      {[before, after].map((page, i) => <div key={i} className="min-w-0">
        <dt className="mb-1 text-xs text-muted">{i ? to : from}</dt>
        <dd className="wrap-anywhere font-medium text-ink"><bdi>{page.title}</bdi></dd>
        <dd><Metadata value={page} /><EvidenceHistory page={page} expired={expired} /></dd>
      </div>)}
    </dl>
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
      <span>{t(before.title === after.title ? 'diff.sameTitle' : 'diff.changedTitle')}</span>
      {diff.kind === 'lines' && <>
        <span className="text-warning">{t('diff.removed', { lines: diff.removed })}</span>
        <span className="text-accent">{t('diff.added', { lines: diff.added })}</span>
      </>}
    </div>
    {diff.kind === 'equal' ? <p className="text-muted">{t('diff.sameBody')}</p> : diff.kind === 'source' ? <>
      <p className="text-xs leading-5 text-muted">{t('diff.large')}</p>
      <SourcePages key={'from-' + before.id + '-' + before.version} label={from} pages={diff.left} />
      <SourcePages key={'to-' + after.id + '-' + after.version} label={to} pages={diff.right} />
    </> : <div className="max-h-[50vh] overflow-auto rounded-lg border border-line" tabIndex={0}
      role="region" aria-label={t('diff.source')}>
      <table className="w-full table-fixed text-xs leading-6">
        <thead className="sticky top-0 bg-sidebar text-muted">
          <tr>
            <th scope="col" className="w-10 py-1">{t('diff.oldLine')}</th>
            <th scope="col" className="w-10">{t('diff.newLine')}</th>
            <th scope="col" className="w-6"><span className="sr-only">{t('diff.change')}</span></th>
            <th scope="col" className="text-left">{t('diff.source')}</th>
          </tr>
        </thead>
        <tbody>{diff.rows.map(({ before, after, raw }, i) => {
          const change = before === null ? 'add' : after === null ? 'remove' : 'keep';
          return <tr key={i} className={`align-top ${change === 'add' ? 'bg-selected text-accent'
            : change === 'remove' ? 'bg-warning/10 text-warning' : ''}`}>
            <td className="text-center font-mono text-muted">{before}</td>
            <td className="text-center font-mono text-muted">{after}</td>
            <td className="text-center font-mono font-semibold">
              <span className="sr-only">{t('diff.' + change)}</span>
              <span aria-hidden>{change === 'add' ? '+' : change === 'remove' ? '−' : ''}</span>
            </td>
            <td className="pr-2">{sourceLine(raw, t)}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>}
  </section>;
}
