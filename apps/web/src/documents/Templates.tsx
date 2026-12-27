import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { ArrowLeft, Check, FileStack, Plus, X } from 'lucide-react';
import { metadataLimits as limits, type Template, type TemplateList, type TemplateWrite } from '@prism/contracts';
import { editText, projectText } from '@prism/markdown';
import { agentLabel } from '@/agents/identity';
import { useLanguage } from '@/hooks/useLanguage';
import { listTemplates, readTemplate, saveTemplate, templateAgents, TemplateError, type TemplateAgent } from './templateApi';

export type ChooseTemplate = (apply: (item: Template) => void) => void;
type Props = {
  expired: () => void;
  onClose: () => void;
  onApply?: (template: Template) => void;
  navigationGuardRef: RefObject<(() => boolean) | undefined>;
};

function Catalog({ expired, open, busy }: {
  expired: () => void;
  open: (id: string) => void;
  busy: boolean;
}) {
  const { t } = useLanguage();
  const [list, setList] = useState<TemplateList>();
  const [after, setAfter] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    void listTemplates(after, controller.signal).then(batch => {
      if (controller.signal.aborted) return;
      setList(old => after && old ? { items: [...old.items, ...batch.items], next: batch.next } : batch);
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof TemplateError && error.reason === 'expired') expired();
      setFailed(true);
    });
    return () => controller.abort();
  }, [expired, after, attempt]);

  return <>
    {list?.items.length === 0 && <p className="py-6 text-center text-muted">{t('templates.empty')}</p>}
    <ul className="divide-y divide-line">
      {list?.items.map(item => <li key={item.id}>
        <button type="button" disabled={busy} aria-label={item.name} onClick={() => open(item.id)}
          className="block w-full rounded-lg px-3 py-3 text-left wrap-anywhere hover:bg-sidebar">
          <span className="flex items-start justify-between gap-2">
            <bdi className="font-medium text-ink">{item.name}</bdi>
            <span className="shrink-0 text-xs text-muted">{t('history.version', { version: item.version })}</span>
          </span>
          {item.description && <span className="mt-1 block text-xs leading-5 text-muted">{item.description}</span>}
        </button>
      </li>)}
    </ul>
    {failed ? <button type="button" className="py-2 text-warning" onClick={() => { setFailed(false); setAttempt(n => n + 1); }}>
      {t('pages.retry')}
    </button> : !list || (after && list.next === after) ? <p role="status">{t('pages.loading')}</p> :
      list.next && <button type="button" disabled={busy} className="py-2 text-accent" onClick={() => setAfter(list.next)}>
        {t('pages.more')}
      </button>}
  </>;
}

function Contents({ item, historical = false }: { item: Template; historical?: boolean }) {
  const { t } = useLanguage();
  return <div className="min-w-0 space-y-3 wrap-anywhere">
    <h3 className="text-base font-semibold text-ink"><bdi>{item.name}</bdi>
      <span className="ml-2 text-xs font-medium text-accent">{t('history.version', { version: item.version })}</span>
    </h3>
    {item.description && <p>{item.description}</p>}
    <p className="text-xs text-muted">{historical ? t('templates.historical') : item.agentIds.length
      ? t('templates.shared', { total: item.agentIds.length }) : t('templates.private')}</p>
    <h4 className="font-medium text-ink">{t('templates.fields')}</h4>
    {item.fields.length ? <ul className="flex flex-wrap gap-2">
      {item.fields.map(name => <li className="max-w-full rounded-md bg-selected px-2 py-1 text-xs text-accent"
        key={name}><bdi>{name}</bdi></li>)}
    </ul> : <p className="text-xs text-muted">{t('templates.noFields')}</p>}
    <h4 className="font-medium text-ink">{t('templates.markdown')}</h4>
    <pre tabIndex={0} className="max-h-64 overflow-auto rounded-lg border border-line bg-sidebar p-3 font-mono text-xs leading-6 whitespace-pre-wrap">
      {item.markdown || t('pages.emptyBody')}
    </pre>
  </div>;
}

const field = 'mt-1.5 block w-full min-w-0 rounded-lg border border-line bg-paper px-3 py-2 text-ink';

function TemplateForm({ draft, change, agents, failed, reload }: {
  draft: TemplateWrite;
  change: (patch: Partial<TemplateWrite>) => void;
  agents: TemplateAgent[] | undefined;
  failed: boolean;
  reload: () => void;
}) {
  const { t } = useLanguage();
  const selected = new Set(draft.agentIds);
  return <>
    <label className="block">{t('templates.name')}
      <input className={field} required maxLength={limits.name} value={draft.name}
        onChange={event => change({ name: event.target.value })} />
    </label>
    <label className="block">{t('templates.description')}
      <input className={field} maxLength={limits.description} value={draft.description}
        onChange={event => change({ description: event.target.value })} />
    </label>
    <label className="block">{t('templates.markdown')}
      <textarea aria-label={t('templates.markdown')} className={field + ' resize-y font-mono text-sm leading-6'}
        rows={6} value={projectText(draft.markdown)}
        onChange={event => change({ markdown: editText(draft.markdown, event.target.value) })} />
    </label>
    <label className="block">{t('templates.fields')}
      <textarea aria-label={t('templates.fields')} className={field + ' resize-y'} rows={3} value={draft.fields.join('\n')}
        placeholder={t('metadata.lines')} onChange={event => change({ fields: event.target.value.split('\n') })} />
    </label>
    <fieldset className="min-w-0 space-y-2 border-t border-line pt-3">
      <legend className="pr-2 font-medium text-ink">{t('templates.connections')}</legend>
      <p className="text-xs leading-5 text-muted">{t('templates.grantHint')}</p>
      {failed ? <button type="button" className="text-warning underline" onClick={reload}>{t('pages.retry')}</button> :
        !agents ? <p role="status">{t('pages.loading')}</p> :
          agents.length === 0 ? <p className="text-muted">{t('templates.private')}</p> :
            agents.map(agent => <label className="flex cursor-pointer items-start gap-2" key={agent.id}>
              <input className="mt-1 accent-accent" type="checkbox" checked={selected.has(agent.id)} onChange={event =>
                change({ agentIds: event.target.checked ? [...draft.agentIds, agent.id] : draft.agentIds.filter(id => id !== agent.id) })} />
              <bdi className="wrap-anywhere" title={agent.id}>{agentLabel(agent.name, agent.id)}</bdi>
            </label>)}
    </fieldset>
  </>;
}

export function Templates({ expired, onClose, onApply, navigationGuardRef }: Props) {
  const { t } = useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [item, setItem] = useState<Template>();
  const [head, setHead] = useState(0);
  const [draft, setDraft] = useState<TemplateWrite>();
  const [agents, setAgents] = useState<TemplateAgent[]>();
  const [agentError, setAgentError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [conflict, setConflict] = useState<Template>();
  const [problem, setProblem] = useState<'load' | 'unknown' | 'invalid' | 'missing' | 'reused'>();
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const editing = Boolean(draft);
  const unknown = problem === 'unknown';
  const historical = Boolean(item && item.version < head);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => {
      pending.current?.abort();
      element.close();
    };
  }, []);

  useEffect(() => {
    if (!editing) return;
    const controller = new AbortController();
    void templateAgents(controller.signal).then(result => {
      if (!controller.signal.aborted) setAgents(result.items);
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof TemplateError && error.reason === 'expired') expired();
      setAgentError(true);
    });
    return () => controller.abort();
  }, [editing, attempt, expired]);

  const canLeave = useCallback(() => {
    if (busy && editing) return false;
    return (!dirty && !unknown) || window.confirm(t(unknown ? 'templates.abandon' : 'templates.discard'));
  }, [busy, editing, dirty, unknown, t]);

  useEffect(() => {
    navigationGuardRef.current = canLeave;
    return () => { navigationGuardRef.current = undefined; };
  }, [navigationGuardRef, canLeave]);

  useEffect(() => {
    if (!dirty && !unknown && !(busy && editing)) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, unknown, busy, editing]);

  function reloadAgents() {
    setAgents(undefined);
    setAgentError(false);
    setAttempt(n => n + 1);
  }

  function edit() {
    if (historical) return;
    setDraft({
      name: item?.name ?? '', description: item?.description ?? '', markdown: item?.markdown ?? '',
      fields: item?.fields ?? [], agentIds: item?.agentIds ?? [], requestId: crypto.randomUUID(), baseVersion: item?.version ?? 0,
    });
    setProblem(undefined);
    reloadAgents();
  }

  function change(patch: Partial<TemplateWrite>) {
    if (!draft || unknown || busy) return;
    setDirty(true);
    setDraft({ ...draft, ...patch, ...(problem && { requestId: crypto.randomUUID() }) });
    setProblem(undefined);
  }

  function finish(close: boolean) {
    if (busy || !canLeave()) return;
    if (close) return onClose();
    setDraft(undefined);
    setDirty(false);
    setConflict(undefined);
    setProblem(undefined);
  }

  async function open(id: string, version?: number) {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setProblem(undefined);
    try {
      const data = await readTemplate(id, version, controller.signal);
      if (controller.signal.aborted) return;
      setItem(data);
      if (!version) setHead(data.version);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof TemplateError && error.reason === 'expired') expired();
      setProblem('load');
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  const fields = draft?.fields.map(name => name.trim()).filter(Boolean) ?? [];
  const invalid = fields.length > limits.fields || fields.some(name => name.length > limits.name)
    || new Set(fields).size !== fields.length || (draft && new TextEncoder().encode(draft.markdown).length > limits.templateBytes);
  const active = new Set(agents?.map(agent => agent.id));
  const unavailable = draft?.agentIds.some(id => !active.has(id)) && agents !== undefined;
  const canSave = draft && !busy && !conflict && !unavailable && agents && draft.name.trim() && !invalid && problem !== 'reused';

  async function save() {
    if (!canSave || !draft || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      const result = await saveTemplate(item?.id, { ...draft, fields }, controller.signal);
      if (controller.signal.aborted) return;
      setItem(result);
      setHead(result.version);
      setProblem(undefined);
      setDirty(false);
      setDraft(undefined);
      // Replaying an accepted save returns that exact revision, possibly no longer the latest.
      if (unknown) {
        try {
          const current = await readTemplate(result.id, undefined, controller.signal);
          if (!controller.signal.aborted) setHead(current.version);
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof TemplateError && error.reason === 'expired') expired();
          setProblem('load');
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof TemplateError && error.latest) {
        setConflict(error.latest);
        setItem(error.latest);
        setHead(error.latest.version);
        setProblem(undefined);
        reloadAgents();
      } else if (error instanceof TemplateError && error.reason === 'expired') expired();
      else if (error instanceof TemplateError && error.reason === 'invalid') setProblem('invalid');
      else if (error instanceof TemplateError && error.reason === 'request_reused') setProblem('reused');
      else if (error instanceof TemplateError && error.reason === 'missing') {
        setProblem('missing');
        reloadAgents();
      } else setProblem('unknown');
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} aria-labelledby="templates-title"
    className="m-auto w-[min(41rem,94vw)] rounded-2xl border border-line bg-paper text-sm text-body shadow-xl backdrop:bg-scrim"
    onCancel={event => { event.preventDefault(); finish(true); }}
    onKeyDown={event => {
      event.stopPropagation();
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (!event.nativeEvent.isComposing && draft && !unknown) void save();
      }
    }}>
    <div className="flex max-h-[90dvh] flex-col">
      <header className="flex items-center gap-3 border-b border-line px-5 py-4">
        <FileStack size={20} className="shrink-0 text-accent" />
        <h2 id="templates-title" className="flex-1 text-lg font-semibold text-ink">{t('templates.title')}</h2>
        <button type="button" onClick={() => finish(true)} disabled={busy}
          className="rounded-lg p-2 hover:bg-sidebar" aria-label={t('templates.close')}><X size={18} /></button>
      </header>
      <div className="min-h-0 space-y-4 overflow-y-auto px-5 py-5">
        {draft ? <>
          <h3 className="font-semibold text-ink">{t(item ? 'templates.edit' : 'templates.new')}</h3>
          {conflict && <div className="space-y-3 rounded-xl border border-line p-3">
            <p role="alert" className="text-warning">{t('templates.conflict', { version: conflict.version })}</p>
            <Contents item={conflict} />
            <button type="button" className="text-accent hover:underline" onClick={() => {
              // Reuse the owner's latest grants only after the new base is explicitly accepted.
              change({ requestId: crypto.randomUUID(), baseVersion: conflict.version, agentIds: conflict.agentIds });
              setConflict(undefined);
            }}>{t('templates.rebase')}</button>
          </div>}
          <fieldset className="min-w-0 space-y-4" disabled={busy || unknown}>
            <TemplateForm draft={draft} change={change} agents={agents} failed={agentError} reload={reloadAgents} />
            {unavailable && <p role="alert" className="text-warning">{t('templates.revoked')}{' '}
              <button type="button" className="underline" onClick={() => change({ agentIds: draft.agentIds.filter(id => active.has(id)) })}>
                {t('templates.remove')}
              </button>
            </p>}
          </fieldset>
        </> : item ? <>
          <button type="button" className="flex items-center gap-1 text-accent hover:underline"
            disabled={busy} onClick={() => { setItem(undefined); setProblem(undefined); }}>
            <ArrowLeft size={15} />{t('templates.back')}
          </button>
          <Contents item={item} historical={historical} />
          <form className="flex flex-wrap items-end gap-2" key={item.version} onSubmit={event => {
            event.preventDefault();
            const version = Number(new FormData(event.currentTarget).get('version'));
            void open(item.id, version === head ? undefined : version);
          }}>
            <label>{t('templates.number')}
              <input type="number" name="version" min={1} max={head} defaultValue={item.version} required className={field + ' w-24'} />
            </label>
            <button className="rounded-lg border border-line px-3 py-2 hover:bg-sidebar" disabled={busy}>{t('templates.view')}</button>
            {historical && <button type="button" className="py-2 text-accent hover:underline"
              disabled={busy} onClick={() => open(item.id)}>{t('templates.latest')}</button>}
          </form>
          {onApply && <p className="text-xs leading-5 text-muted">{t('templates.applyHint')}</p>}
        </> : <>
          <p className="text-xs leading-5 text-muted">{t('templates.intro')}</p>
          <Catalog open={open} busy={busy} expired={expired} />
        </>}
      </div>
      <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-line px-5 py-4">
        {problem && <p role="alert" className="w-full text-warning">{t('templates.' + problem)}</p>}
        {invalid && <p role="alert" className="w-full text-warning">{t('templates.limits', limits)}</p>}
        {draft ? <>
          <button type="button" className="mr-auto py-2 text-muted" disabled={busy} onClick={() => finish(false)}>{t('pages.cancel')}</button>
          <button type="button" className="primary disabled:opacity-50" disabled={!canSave} onClick={save}>
            <Check size={15} />{t(busy ? 'pages.saving' : unknown ? 'templates.retry' : 'templates.save')}
          </button>
        </> : item ? <>
          {!historical && <button type="button" disabled={busy || problem === 'load'} className="py-2 text-accent hover:underline" onClick={edit}>
            {t('templates.edit')}
          </button>}
          {onApply && <button type="button" className="primary" disabled={busy || problem === 'load'} onClick={() => onApply(item)}>
            {t('templates.apply')}
          </button>}
        </> : <button type="button" className="primary" disabled={busy} onClick={edit}>
          <Plus size={15} />{t('templates.new')}
        </button>}
      </footer>
    </div>
  </dialog>;
}
