import { useCallback, useEffect, useRef, useState } from 'react';
import { skillLimits, type SkillChange, type SkillContent, type SkillEntry, type SkillSummary } from '@prism/contracts';
import { editText, projectText } from '@prism/markdown';
import { useItem } from './useSkillData';
import { useLanguage } from '@/hooks/useLanguage';
import { readSkill, saveSkill, SkillError } from './api';
import { field, LoadError, secondary, type FormSession, type Session } from './Data';
import { ChooseTarget, Readers, Rule } from './Rule';

export type Mode = 'edit' | 'publish' | 'rollback' | 'disable';
type Props = FormSession & {
  mode: Mode;
  entry?: SkillEntry;
  head?: SkillSummary;
  cancel: () => void;
  saved: (item: SkillEntry) => void;
};

function Conflict({ id, expired, resume, restart }: Session & {
  id: string; resume: ((latest: SkillEntry) => void) | undefined; restart: () => void;
}) {
  const { t } = useLanguage();
  const load = useCallback((signal: AbortSignal) => readSkill(id, undefined, signal), [id]);
  const { data, failed, retry } = useItem(load, expired);
  return <section className="space-y-3 border-t border-line pt-4">
    <p role="alert" className="text-warning">{t('skills.conflict')}</p>
    {failed ? <LoadError retry={retry} /> : !data ? <p role="status">{t('pages.loading')}</p> : <>
      <p>{t('skills.latest')} · {t('skills.record', { version: data.entry.version })} · {t('skills.action.' + data.entry.action)}</p>
      <Rule item={data.entry} expired={expired} />
      {resume && <button className="primary" onClick={() => resume(data.entry)}>{t('skills.resume')}</button>}
      <button className={secondary} onClick={restart}>{t('skills.reload')}</button>
    </>}
  </section>;
}

function content({ name, description, body, parentId, templateId }: SkillContent): SkillContent {
  return {
    name: name.trim(), description: description.trim(), body,
    ...(parentId && { parentId }), ...(templateId && { templateId }),
  };
}

export function SkillEditor({ mode, entry, head, expired, onDirty, cancel, saved }: Props) {
  const { t } = useLanguage();
  const [value, setValue] = useState<SkillContent>(() => entry ? content(entry) : { name: '', description: '', body: '' });
  const [base, setBase] = useState(head);
  const [review, setReview] = useState(mode !== 'edit');
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [dirty, setDirty] = useState(false);
  const [problem, setProblem] = useState<'invalid' | 'conflict' | 'missing' | 'request_reused'>();
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState<SkillChange>();
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const editing = mode === 'edit' || mode === 'publish';
  const action = editing ? 'publish' : mode;
  const locked = busy || Boolean(uncertain) || problem === 'conflict';
  const tooLarge = new TextEncoder().encode(value.body).length > skillLimits.bodyBytes;
  const valid = value.name.trim() && value.description.trim() && value.body.trim() && !tooLarge;

  function markDirty() {
    setDirty(true);
    onDirty(true);
  }

  function change(patch: Partial<SkillContent>) {
    setValue(current => ({ ...current, ...patch }));
    setProblem(undefined);
    markDirty();
  }

  function back() {
    if (dirty && !window.confirm(t('skills.discard'))) return;
    onDirty(false);
    cancel();
  }

  function showReview(next: boolean) {
    setAgentIds([]);
    setReview(next);
    setProblem(undefined);
  }

  async function send(input: SkillChange) {
    if (pending.current) return;
    markDirty();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setProblem(undefined);
    setUncertain(undefined);
    try {
      const result = await saveSkill(entry?.id, input, controller.signal);
      if (controller.signal.aborted) return;
      onDirty(false);
      saved(result);
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = error instanceof SkillError ? error.reason : undefined;
      if (reason === 'expired') expired();
      if (reason === 'conflict' || reason === 'invalid' || reason === 'missing' || reason === 'request_reused') {
        setProblem(reason);
        if (reason === 'missing') setAgentIds([]);
      } else setUncertain(input);
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  function submit() {
    const stamp = { requestId: crypto.randomUUID(), baseVersion: base?.version ?? 0 };
    if (mode === 'disable') return void send({ ...stamp, action: 'disable' });
    if (mode === 'rollback' && entry) return void send({ ...stamp, action: 'rollback', sourceVersion: entry.version, agentIds });
    if (!review) return void send({ ...stamp, action: 'draft', ...content(value) });
    void send({ ...stamp, action: 'publish', ...content(value), agentIds });
  }

  return <section className="space-y-5 text-sm leading-6">
    <h1 className="text-2xl font-bold text-ink">{t(review ? 'skills.preview.' + action : entry ? 'skills.edit' : 'skills.new')}</h1>
    {base && <p className="text-xs text-muted">{t('skills.base', { version: base.version })}</p>}
    <fieldset className="min-w-0 space-y-4" disabled={locked}>
      {review ? <>
        {mode === 'rollback' && entry && <p className="text-muted">{t('skills.restoreFrom', {
          version: entry.version, release: entry.release,
        })}</p>}
        <Rule item={content(value)} expired={expired} />
        {mode === 'disable' ? <p className="text-warning">{t('skills.disableHint', { release: entry?.release })}</p> : <>
          <p className="rounded-xl bg-selected p-4 text-accent">{t('skills.share')}</p>
          <Readers key={problem ?? 'select'} expired={expired} selected={agentIds} change={ids => {
            markDirty();
            setAgentIds(ids);
          }} />
        </>}
        <p className="text-xs text-muted">{t('skills.static')}</p>
      </> : <>
        <p className="text-muted">{t('skills.private')}</p>
        <button className={secondary} onClick={() => {
          if ((value.name || value.description || value.body) && !window.confirm(t('skills.replace'))) return;
          change({ name: t('skills.sample.name'), description: t('skills.sample.description'), body: t('skills.sample.body') });
        }}>{t('skills.example')}</button>
        <label className="block">{t('skills.name')}
          <input required className={field} maxLength={skillLimits.name} value={value.name} onChange={e => change({ name: e.target.value })} />
        </label>
        <label className="block">{t('skills.description')}
          <input required className={field} maxLength={skillLimits.description} value={value.description}
            onChange={e => change({ description: e.target.value })} />
        </label>
        <label className="block">{t('skills.body')}
          <textarea required className={field + ' resize-y font-mono leading-6'} rows={12} value={projectText(value.body)}
            onChange={e => change({ body: editText(value.body, e.target.value) })} />
        </label>
        {tooLarge && <p role="alert" className="text-warning">{t('skills.tooLarge', { limit: skillLimits.bodyBytes / 1024 })}</p>}
        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          <ChooseTarget kind="parentId" value={value.parentId} expired={expired} choose={parentId => change({ parentId })} />
          <ChooseTarget kind="templateId" value={value.templateId} expired={expired} choose={templateId => change({ templateId })} />
        </div>
        <p className="text-xs text-muted">{t('skills.targets')}</p>
      </>}
    </fieldset>
    {problem === 'conflict' && base ? <Conflict id={base.id} expired={expired} restart={back}
      resume={editing ? latest => { setBase(latest); showReview(false); } : undefined} /> :
      problem && <p role="alert" className="text-warning">{t('skills.' + problem)}</p>}
    {uncertain && <p role="alert" className="text-warning">{t('skills.uncertain')}{' '}
      <button className="underline" onClick={() => void send(uncertain)}>{t('skills.retry')}</button>
    </p>}
    <div className="flex flex-wrap gap-3">
      {!locked && (review ? <>
        <button className="primary" disabled={mode !== 'disable' && agentIds.length === 0} onClick={submit}>
          {t('skills.confirm.' + action)}
        </button>
        {editing && <button className={secondary} onClick={() => showReview(false)}>{t('skills.backToEdit')}</button>}
      </> : <>
        <button className="primary" disabled={!valid} onClick={submit}>{t('skills.save')}</button>
        <button className={secondary} disabled={!valid} onClick={() => showReview(true)}>{t('skills.preview.publish')}</button>
      </>)}
      {busy ? <p role="status">{t('skills.saving')}</p> : <button className={secondary} onClick={back}>{t('skills.cancel')}</button>}
    </div>
  </section>;
}
