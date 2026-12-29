import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Download, Plus, ScrollText } from 'lucide-react';
import { officialSkill, type SkillSummary } from '@prism/contracts';
import { useItem, useList } from './useSkillData';
import { agentLabel } from '@/agents/identity';
import { useLanguage } from '@/hooks/useLanguage';
import { downloadSkill, listSkills, readSkill, SkillError } from './api';
import { field, ListActions, LoadError, secondary, type FormSession, type Session } from './Data';
import { Readers, Rule } from './Rule';
import { SkillEditor, type Mode } from './SkillEditor';

function State({ item }: { item: SkillSummary }) {
  const { t } = useLanguage();
  return <span className="inline-block rounded-md bg-selected px-2 py-1 text-xs text-accent">
    {item.publishedVersion ? t('skills.active', { release: item.release }) :
      t(item.release ? 'skills.stopped' : 'skills.unpublished')}
  </span>;
}

function Catalog({ expired }: Session) {
  const { t, language } = useLanguage();
  const list = useList(listSkills, expired);
  return <>
    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <h1 className="text-3xl font-bold tracking-tight text-ink">{t('skills.title')}</h1>
      <a className="primary" href="#skills/new"><Plus size={16} />{t('skills.new')}</a>
    </div>
    <section aria-labelledby="official-skill" className="mb-6 space-y-2 rounded-xl bg-sidebar px-4 py-3 text-sm leading-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <h2 id="official-skill" className="font-semibold text-ink">{t('skills.official')}</h2>
        <span className="mr-auto text-xs text-muted">{t('skills.builtIn', { version: officialSkill.version })}</span>
        <Export id={officialSkill.skillId} release={officialSkill.version} expired={expired} />
      </div>
      <p>{t('skills.officialIntro')}</p>
      <details>
        <summary className="cursor-pointer font-medium text-ink">{t('skills.guide')}</summary>
        <ul className="mt-3 list-disc space-y-1 pl-4 wrap-anywhere">
          {['dynamic', 'local', 'hook', 'manual'].map(key => <li key={key}>{t('skills.' + key)}</li>)}
        </ul>
      </details>
    </section>
    <p className="mb-4 text-sm leading-6 text-muted">{t('skills.intro')}</p>
    {list.items?.length === 0 && <div className="rounded-xl border border-line p-8 text-center">
      <ScrollText className="mx-auto mb-3 text-accent" />
      <h2 className="font-semibold text-ink">{t('skills.empty')}</h2>
      <p className="mt-2 text-sm text-muted">{t('skills.start')}</p>
    </div>}
    <ul className="divide-y divide-line">
      {list.items?.map(item => <li key={item.id}>
        <a href={'#skills/' + item.id} className="block space-y-2 rounded-lg px-3 py-4 wrap-anywhere hover:bg-sidebar">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <bdi className="font-semibold text-ink">{item.name}</bdi>
            <State item={item} />
          </div>
          <p className="text-sm leading-6"><bdi>{item.description}</bdi></p>
          <p className="text-xs leading-5 text-muted">{t('skills.record', { version: item.version })} · {t('skills.action.' + item.action)}
            {' · '}{new Date(item.updatedAt).toLocaleString(language)}</p>
        </a>
      </li>)}
    </ul>
    <ListActions {...list} />
  </>;
}

function Export({ id, release, expired, refresh }: Session & { id: string; release: number; refresh?: () => void }) {
  const { t } = useLanguage();
  const pending = useRef<AbortController | null>(null);
  const [status, setStatus] = useState<'idle' | 'busy' | 'changed' | 'failed'>('idle');
  useEffect(() => () => pending.current?.abort(), []);
  async function download() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setStatus('busy');
    try {
      await downloadSkill(id, release, controller.signal);
      setStatus('idle');
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = error instanceof SkillError ? error.reason : undefined;
      if (reason === 'expired') expired();
      setStatus(reason === 'missing' || reason === 'skill_changed' ? 'changed' : 'failed');
    } finally {
      pending.current = null;
    }
  }
  return <>
    {status !== 'changed' && <button className="inline-flex items-center gap-1.5 text-accent hover:underline disabled:opacity-60"
      disabled={status === 'busy'} onClick={() => void download()}><Download size={15} />
      {id === officialSkill.skillId ? t('skills.downloadOfficial') : t('skills.download')}
    </button>}
    {status === 'failed' && <p role="alert" className="text-warning">{t('skills.exportFailed')}</p>}
    {status === 'changed' && <p role="alert" className="text-warning">
      {refresh ? <>{t('skills.changed')}{' '}
        <button className="underline" onClick={refresh}>{t('skills.reload')}</button>
      </> : t('skills.officialChanged')}
    </p>}
  </>;
}

type DetailProps = FormSession & {
  id: string;
  version: number | undefined;
  open: (version?: number) => void;
};

function Detail({ id, version, open, expired, onDirty }: DetailProps) {
  const { t, language } = useLanguage();
  const load = useCallback((signal: AbortSignal) => readSkill(id, version, signal), [id, version]);
  const { data, failed, retry } = useItem(load, expired);
  const [mode, setMode] = useState<Mode>();
  if (failed) return <LoadError retry={retry} />;
  if (!data) return <p role="status">{t('pages.loading')}</p>;
  const { entry, versions, suggestions } = data;
  const head = versions[0]!;
  const active = versions.find(item => item.version === head.publishedVersion);
  const current = entry.version === head.version;
  const live = entry.version === active?.version;
  const released = entry.action === 'publish' || entry.action === 'rollback';
  if (mode) return <SkillEditor mode={mode} entry={entry} head={head} expired={expired} onDirty={onDirty}
    cancel={() => open()} saved={() => open()} />;
  return <div className="space-y-5 text-sm leading-6">
    <h1 className="text-2xl font-bold text-ink">{t('skills.detail')}</h1>
    <section className="space-y-2 rounded-xl bg-sidebar p-4">
      <div className="flex flex-wrap items-center gap-3">
        <State item={head} />
        {active && <>
          <bdi className="mr-auto font-medium wrap-anywhere">{active.name}</bdi>
          {!live && <button className="text-accent hover:underline" onClick={() => open(active.version)}>{t('skills.viewLive')}</button>}
          <Export id={active.id} release={active.release} expired={expired} refresh={() => open()} />
        </>}
      </div>
      {active && <p className="text-xs leading-5 text-muted">{t('skills.static')}</p>}
    </section>
    <div className="flex flex-wrap items-end gap-3">
      <label className="min-w-0 flex-1 basis-60">{t('skills.history')}
        <select className={field} value={entry.version} onChange={event => open(Number(event.target.value))}>
          {versions.map(record => <option key={record.version} value={record.version}>
            {t('skills.record', { version: record.version })} · {t('skills.action.' + record.action)}
            {record.publishedVersion === record.version && ' · ' + t('skills.release', { release: record.release })}
            {' · '}{new Date(record.updatedAt).toLocaleString(language)}
          </option>)}
        </select>
      </label>
      <button className={secondary} onClick={() => open()}>{t('skills.reload')}</button>
    </div>
    <p className="text-muted">{t(current ? 'skills.latest' : 'skills.historical')} · {t('skills.record', { version: entry.version })}
      {' · '}{t('skills.action.' + entry.action)}
      {released && ' · ' + t('skills.release', { release: entry.release })}
      {entry.rollbackFrom && ' · ' + t('skills.rolledBack', { version: entry.rollbackFrom })}
    </p>
    <Rule item={entry} expired={expired} />
    {released && <Readers selected={entry.agentIds} expired={expired} />}
    <div className="flex flex-wrap gap-3">
      {current && <>
        <button className={secondary} onClick={() => setMode('edit')}>{t('skills.edit')}</button>
        <button className="primary" onClick={() => setMode('publish')}>{t('skills.preview.publish')}</button>
      </>}
      {live && <button className="rounded-lg border border-line px-3 py-2 text-warning hover:bg-sidebar"
        onClick={() => setMode('disable')}>{t('skills.preview.disable')}</button>}
      {released && !current && <button className="primary" onClick={() => setMode('rollback')}>{t('skills.preview.rollback')}</button>}
    </div>
    <section className="border-t border-line pt-5" aria-label={t('skills.suggestions')}>
      <h2 className="font-semibold text-ink">{t('skills.suggestions')}</h2>
      <p className="mt-1 text-xs text-muted">{t(suggestions.length ? 'skills.readOnly' : 'skills.noSuggestions')}</p>
      {suggestions.map(item => <div key={item.id} className="mt-3 rounded-lg bg-sidebar p-4 wrap-anywhere">
        <p className="text-xs text-muted"><bdi>{agentLabel(item.agentName, item.agentId)}</bdi> · {t('skills.release', { release: item.release })}
          {' · '}{new Date(item.createdAt).toLocaleString(language)}</p>
        <p className="mt-2 whitespace-pre-wrap">{item.text}</p>
      </div>)}
    </section>
  </div>;
}

export function Skills({ route, expired, onDirty }: FormSession & { route: string }) {
  const { t } = useLanguage();
  const id = route.split('/')[1];
  const [view, setView] = useState<{ version?: number; key: number }>({ key: 0 });
  if (!id) return <Catalog expired={expired} />;
  return <>
    <a className="mb-5 inline-flex items-center gap-2 text-sm text-accent hover:underline" href="#skills">
      <ArrowLeft size={15} />{t('skills.back')}
    </a>
    {id === 'new' ? <SkillEditor mode="edit" onDirty={onDirty} expired={expired}
      cancel={() => { location.hash = 'skills'; }} saved={item => location.replace('#skills/' + item.id)} /> :
      <Detail id={id} key={view.key} version={view.version} onDirty={onDirty} expired={expired}
        open={version => setView(old => ({ key: old.key + 1, ...(version && { version }) }))} />}
  </>;
}
