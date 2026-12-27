import { useEffect, useRef, useState } from 'react';
import { ArrowUpRight, FolderInput, LockKeyhole, X } from 'lucide-react';
import {
  agentAccess, pageSettings, type DocumentRef, type EffectiveAccess, type LibraryPage, type MovePreview, type MoveRequest,
  type PagePermissions, type PageSetting, type PermissionChange,
} from '@prism/contracts';
import { agentLabel } from '@/agents/identity';
import { useLanguage } from '@/hooks/useLanguage';
import { changeTree, previewMove, readPermissions, RequestError } from './api';
import { PageList } from './PageList';

type Props = {
  mode: 'permissions' | 'move';
  page: LibraryPage;
  expired: () => void;
  onClose: () => void;
  onSaved: () => void;
};

type Problem = 'load' | 'preview' | 'unknown' | 'invalid' | 'missing' | 'stale_preview' | 'request_reused';
type Entry = PagePermissions['items'][number];

function accessKey(access: EffectiveAccess, suggestOnly?: boolean) {
  return access === 'none' ? 'tree.none' : 'agents.' + (suggestOnly ? 'suggest' : access);
}

function DocumentLink({ item }: { item: DocumentRef }) {
  const { t } = useLanguage();
  return <a className="wrap-anywhere text-accent hover:underline" href={'#doc/' + item.id} target="_blank"
    rel="noreferrer" aria-label={t('tree.open', { title: item.title })}>
    <bdi>{item.title}</bdi><ArrowUpRight className="ml-0.5 inline-block" size={13} />
  </a>;
}

function AccessResult({ active, selection }: { active: Entry; selection: PageSetting }) {
  const { t } = useLanguage();
  const next = selection === 'inherit' ? active.inheritedAccess : selection === 'write' ? active.access : selection;
  const levels: EffectiveAccess[] = ['none', ...agentAccess];
  const expands = levels.indexOf(next) > levels.indexOf(active.effective);
  return (
    <p aria-live="polite" className={`font-medium ${expands ? 'text-warning' : 'text-ink'}`}>
      <span>{t('tree.result', { access: t(accessKey(next, active.suggestOnly)) })}</span>
      {expands && <span className="ml-2 inline-block text-xs">{t('tree.expands')}</span>}
    </p>
  );
}

function SourceImpact({ active, setting, selected, change }: {
  active: Entry; setting: PageSetting; selected: string[]; change: (ids: string[]) => void;
}) {
  const { t } = useLanguage();
  const next = setting === 'inherit' ? active.inheritedAccess : setting === 'write' ? active.access : setting;
  const levels: EffectiveAccess[] = ['none', ...agentAccess];
  if (!active.retainedSources?.length || levels.indexOf(next) >= levels.indexOf(active.effective)) return null;
  return <fieldset className="space-y-2 rounded-xl border border-line bg-sidebar p-4">
    <legend className="font-medium text-ink">{t('evidence.retained')}</legend>
    <p className="wrap-anywhere text-xs leading-5 text-muted">
      {t('evidence.restrict', { name: agentLabel(active.name, active.agentId), access: t('sources.' + next) })}
    </p>
    {active.retainedSources.map(item => <label key={item.id} className="flex items-center gap-2">
      <input type="checkbox" className="accent-accent" checked={selected.includes(item.id)}
        disabled={levels.indexOf(item.access) <= levels.indexOf(next)}
        onChange={event => change(event.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} />
      <bdi className="min-w-0 flex-1 wrap-anywhere" title={item.id}>{item.title} · {item.id.slice(0, 8)}</bdi>
      <span className="text-xs text-muted">{t('sources.' + item.access)}</span>
    </label>)}
  </fieldset>;
}

function PermissionEditor({ items, active, selection, selectAgent, selectSetting }: {
  items: Entry[];
  active: Entry;
  selection: PageSetting;
  selectAgent: (id: string) => void;
  selectSetting: (setting: PageSetting) => void;
}) {
  const { t } = useLanguage();
  return <>
    <label className="block font-medium text-ink">{t('tree.connection')}
      <select className="mt-2 block w-full rounded-lg border border-line bg-paper px-3 py-2"
        value={active.agentId} onChange={event => selectAgent(event.target.value)}>
        {items.map(item => <option key={item.agentId} value={item.agentId}>
          {agentLabel(item.name, item.agentId)}
        </option>)}
      </select>
    </label>
    <dl className="grid gap-3 rounded-xl bg-sidebar p-4 sm:grid-cols-2">
      <div><dt className="mb-1 text-xs text-muted">{t('tree.effective')}</dt>
        <dd className="font-medium text-ink">{t(accessKey(active.effective, active.suggestOnly))}</dd></div>
      <div><dt className="mb-1 text-xs text-muted">{t('tree.cap')}</dt>
        <dd>{t(accessKey(active.access, active.suggestOnly))}</dd></div>
      <div className="sm:col-span-2">
        <dt className="mb-1 text-xs text-muted">{t(active.setting === 'inherit' ? 'tree.source' : 'tree.ifInherit')}</dt>
        <dd>{active.inheritedFrom ? <DocumentLink item={active.inheritedFrom} /> : t('tree.private')}</dd>
      </div>
    </dl>
    <fieldset>
      <legend className="mb-2 font-medium text-ink">{t('tree.setting')}</legend>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {pageSettings.map(setting => <label key={setting}
          className="flex cursor-pointer items-center gap-2 rounded-lg border border-line px-3 py-2 has-checked:border-accent has-checked:bg-selected has-checked:text-accent">
          <input type="radio" name="setting" className="accent-accent" value={setting}
            checked={selection === setting} onChange={() => selectSetting(setting)} />
          {t('tree.' + setting)}
        </label>)}
      </div>
      <p className="mt-2 text-xs leading-5 text-muted">{t('tree.' + selection + 'Hint')}</p>
    </fieldset>
    <div className="border-t border-line pt-4 text-sm leading-6">
      <p>{t('tree.impact', { following: active.following, exceptions: active.exceptions })}</p>
      {active.exceptionRoots.length > 0 && <details key={active.agentId} className="mt-2">
        <summary className="cursor-pointer text-accent">{t('tree.exceptions', { amount: active.exceptionRoots.length })}</summary>
        <ul className="mt-2 list-disc pl-5">
          {active.exceptionRoots.map(root => <li key={root.id}><DocumentLink item={root} /></li>)}
        </ul>
      </details>}
    </div>
  </>;
}

function MovePicker({ target, choose, expired }: {
  target: DocumentRef | null | undefined;
  choose: (target: DocumentRef | null) => void;
  expired: () => void;
}) {
  const { t } = useLanguage();
  const [expanded, setExpanded] = useState(new Set<string>());
  function toggle(id: string) {
    setExpanded(current => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  return <fieldset className="min-w-0">
    <legend className="mb-2 font-medium text-ink">{t('tree.destination')}</legend>
    <div className="max-h-[42vh] overflow-auto rounded-lg border border-line p-1">
      <label className="mb-1 flex cursor-pointer items-center gap-2 border-b border-line pl-[27px] py-2">
        <input type="radio" name="rootId" className="accent-accent" checked={target === null} onChange={() => choose(null)} />
        {t('tree.top')}
      </label>
      <PageList parent={null} tree={{ current: target?.id ?? '', expanded, toggle, choose }}
        refresh={0} expired={expired} />
    </div>
    {target !== undefined && <p className="mt-3 wrap-anywhere font-medium text-accent" aria-live="polite">
      {t('tree.selected', { title: target?.title ?? t('tree.top') })}
    </p>}
    <p className="mt-3 text-xs leading-5 text-muted">{t('tree.moveHint')}</p>
  </fieldset>;
}

function MoveChange({ change }: { change: MovePreview['changes'][number] }) {
  const { t } = useLanguage();
  const { document, agentId, agentName, before, after, setting, suggestOnly, attachments, sources } = change;
  const filesLabel = before === 'none'
    ? after === 'none' ? 'tree.filesHidden' : 'tree.filesGained'
    : after === 'none' ? 'tree.filesLost' : 'tree.filesRetained';
  return <li className="space-y-2 py-3">
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
      <div className="min-w-0">
        <DocumentLink item={document} />
        <p className="mt-1 wrap-anywhere text-xs text-muted">
          <bdi title={agentId}>{agentLabel(agentName, agentId)}</bdi>{' · '}{t('tree.' + setting)}
        </p>
      </div>
      <span className="text-xs font-medium text-ink">{before === after
        ? t('tree.unchanged', { access: t(accessKey(after, suggestOnly)) })
        : t('tree.changed', { before: t(accessKey(before, suggestOnly)), after: t(accessKey(after, suggestOnly)) })}</span>
    </div>
    {attachments.length > 0 && <div className="text-xs leading-5">
      <p className={filesLabel === 'tree.filesGained' ? 'font-medium text-warning' : 'text-muted'}>{t(filesLabel)}</p>
      <ul className="list-disc pl-5">{attachments.map(file =>
        <li key={file.id} className="wrap-anywhere"><bdi>{file.name}</bdi></li>)}</ul>
    </div>}
    {sources.length > 0 && <div className="text-xs leading-5">
      <p className="text-muted">{t('tree.independent')}</p>
      <ul>{sources.map(item => <li key={item.id} className="flex flex-wrap items-baseline justify-between gap-x-2 py-0.5">
        <a className="min-w-0 wrap-anywhere text-accent hover:underline" href={'#source/' + item.id}
          target="_blank" rel="noreferrer" aria-label={t('tree.open', { title: item.title + ' · ' + item.id.slice(0, 8) })}>
          <bdi>{item.title}</bdi>{' · '}<bdi title={item.id}>{item.id.slice(0, 8)}</bdi>
          <ArrowUpRight className="ml-0.5 inline-block" size={12} />
        </a>
        <span>{t(item.linked && item.cited ? 'tree.linkedAndCited' : item.linked ? 'tree.linked' : 'tree.cited')}
          {' · '}{t('sources.' + item.access)}</span>
      </li>)}</ul>
    </div>}
  </li>;
}

function MoveImpact({ preview }: { preview: MovePreview }) {
  const { t } = useLanguage();
  return <>
    <dl className="grid gap-3 rounded-xl bg-sidebar p-4 sm:grid-cols-2">
      <div><dt className="mb-1 text-xs text-muted">{t('tree.from')}</dt>
        <dd>{preview.from ? <DocumentLink item={preview.from} /> : t('tree.top')}</dd></div>
      <div><dt className="mb-1 text-xs text-muted">{t('tree.to')}</dt>
        <dd>{preview.to ? <DocumentLink item={preview.to} /> : t('tree.top')}</dd></div>
    </dl>
    <div>
      <h3 className="mb-2 font-semibold text-ink">{t('tree.subtree', { total: preview.subtreeSize })}</h3>
      <p className="mb-2 text-xs leading-5 text-muted">
        {t('tree.moveEvidence', { files: preview.attachments, sources: preview.sources })}
      </p>
      {preview.changes.length === 0 ? <p className="text-muted">{t('tree.noChanges')}</p> :
        <ul className="divide-y divide-line">
          {preview.changes.map(change => <MoveChange key={change.agentId + ':' + change.document.id} change={change} />)}
        </ul>}
    </div>
  </>;
}

export function TreeDialog({ mode, page, expired, onClose, onSaved }: Props) {
  const { t } = useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [permissions, setPermissions] = useState<PagePermissions>();
  const [reload, setReload] = useState(0);
  const [agent, setAgent] = useState('');
  const [setting, setSetting] = useState<PageSetting>();
  const [target, setTarget] = useState<DocumentRef | null>();
  const [selected, setSelected] = useState<string[]>([]);
  const [preview, setPreview] = useState<MovePreview>();
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState<PermissionChange | MoveRequest>();
  const [problem, setProblem] = useState<Problem>();
  const [saved, setSaved] = useState(false);
  const moving = mode === 'move';
  const active = permissions?.items.find(item => item.agentId === agent) ?? permissions?.items[0];
  const sameTarget = target !== undefined && (target?.id === page.id || (target?.id ?? null) === page.parentId);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => {
      pending.current?.abort();
      element.close();
    };
  }, []);

  useEffect(() => {
    if (moving) return;
    const controller = new AbortController();
    void readPermissions(page.id, controller.signal).then(data => {
      if (!controller.signal.aborted) setPermissions(data);
    }, error => {
      if (controller.signal.aborted) return;
      if (error instanceof RequestError && error.reason === 'expired') expired();
      setProblem('load');
    });
    return () => controller.abort();
  }, [page.id, moving, reload, expired]);

  function reloadPermissions() {
    setSelected([]);
    setPermissions(undefined);
    setSetting(undefined);
    setProblem(undefined);
    setReload(n => n + 1);
  }

  async function review() {
    if (target === undefined || pending.current || retry) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setAccepted(false);
    setProblem(undefined);
    setPreview(undefined);
    try {
      const result = await previewMove(page.id, target?.id ?? null, controller.signal);
      if (!controller.signal.aborted) setPreview(result);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof RequestError && error.reason === 'expired') expired();
      setProblem(error instanceof RequestError && error.reason === 'invalid' ? 'invalid' : 'preview');
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  async function save() {
    if (pending.current) return;
    let input = retry;
    if (!input && moving && preview && (!preview.expands || accepted)) {
      input = {
        parentId: preview.to?.id ?? null, treeVersion: preview.treeVersion, baseVersion: preview.baseVersion,
        requestId: crypto.randomUUID(), previewToken: preview.previewToken, acceptExpansion: accepted,
      };
    }
    if (!input && !moving && permissions && active && setting && setting !== active.setting) {
      input = {
        ...(permissions.sourceVersion && { sourceVersion: permissions.sourceVersion, syncSourceIds: selected }),
        agentId: active.agentId, setting, treeVersion: permissions.treeVersion,
        baseVersion: permissions.baseVersion, requestId: crypto.randomUUID(),
      };
    }
    if (!input) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setProblem(undefined);
    try {
      const result = await changeTree(page.id, input, controller.signal);
      if (controller.signal.aborted) return;
      if (result.documentId !== page.id) throw new Error('invalid response');
      setRetry(undefined);
      onSaved();
      if (moving) onClose();
      else {
        if ('agentId' in input) setAgent(input.agentId);
        setSaved(true);
        reloadPermissions();
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      const reason = error instanceof RequestError ? error.reason : undefined;
      if (reason === 'expired') expired();
      if (reason === 'stale_preview' || reason === 'request_reused' || reason === 'invalid' || reason === 'missing') {
        setRetry(undefined);
        setAccepted(false);
        setProblem(reason);
      } else {
        // The server may have committed. Freeze every field, including the original preview token.
        setRetry(input);
        setProblem('unknown');
      }
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  const recheck = Boolean(problem && !retry && (!moving || preview));
  const saving = busy && (!moving || preview !== undefined);
  function close() {
    if (saving || (retry && !window.confirm(t('tree.leave')))) return;
    pending.current?.abort();
    onClose();
  }

  const Icon = moving ? FolderInput : LockKeyhole;
  return (
    <dialog ref={dialog} aria-labelledby="tree-title" onCancel={event => { event.preventDefault(); close(); }}
      className="m-auto w-[min(41rem,94vw)] rounded-2xl border border-line bg-paper text-sm text-body shadow-xl backdrop:bg-scrim">
      <div className="flex max-h-[90dvh] flex-col">
        <header className="flex items-center gap-3 border-b border-line px-5 py-4">
          <Icon className="shrink-0 text-accent" size={20} />
          <div className="min-w-0 flex-1">
            <h2 id="tree-title" className="text-lg font-semibold text-ink">{t('tree.' + mode)}</h2>
            <p className="truncate text-xs text-muted">{preview?.document.title ?? page.title}</p>
          </div>
          <button className="rounded-lg p-2 hover:bg-sidebar" disabled={saving} onClick={close} aria-label={t('tree.close')}>
            <X size={18} />
          </button>
        </header>
        <div className="min-h-0 overflow-y-auto px-5 py-5">
          <fieldset className="min-w-0 space-y-4" disabled={busy || Boolean(retry) || recheck}>
            {moving ? (preview ? <MoveImpact preview={preview} /> :
              <MovePicker target={target} choose={item => { setTarget(item); setProblem(undefined); }} expired={expired} />
            ) : !permissions ? !problem && <p className="text-muted">{t('pages.loading')}</p> :
              !active ? <p className="text-muted">{t('tree.empty')}</p> :
                <><PermissionEditor items={permissions.items} active={active} selection={setting ?? active.setting}
                  selectAgent={value => {
                    setSelected([]);
                    setAgent(value);
                    setSetting(undefined);
                    setSaved(false);
                  }}
                  selectSetting={value => { setSelected([]); setSetting(value); setSaved(false); }} />
                  <SourceImpact active={active} setting={setting ?? active.setting} selected={selected} change={setSelected} /></>}
          </fieldset>
        </div>
        <footer className="space-y-3 border-t border-line px-5 py-4">
          {active && !problem && !saved && <AccessResult active={active} selection={setting ?? active.setting} />}
          {saved && <p role="status" className="text-accent">{t('tree.saved')}</p>}
          {problem && <p role="alert" className="text-warning">
            {t('tree.' + (problem === 'invalid' && !moving ? 'invalidSetting' : problem))}
          </p>}
          {moving && !preview && !problem && sameTarget && <p role="alert" className="text-warning">{t('tree.invalid')}</p>}
          {preview?.expands && <label className="flex items-start gap-2 font-medium text-warning">
            <input type="checkbox" className="mt-1 accent-accent" checked={accepted}
              disabled={busy || Boolean(retry) || recheck} onChange={event => setAccepted(event.target.checked)} />
            {t('tree.accept')}
          </label>}
          <div className="flex flex-wrap items-center justify-end gap-3">
            <button className="mr-auto py-2 text-muted hover:text-ink" disabled={saving} onClick={close}>
              {t(retry ? 'tree.stop' : 'pages.cancel')}
            </button>
            {preview && !retry && <button className="py-2 text-accent" disabled={busy} onClick={() => {
              setPreview(undefined);
              setAccepted(false);
              setProblem(undefined);
            }}>{t('tree.chooseAgain')}</button>}
            {busy ? <p role="status">{t(saving ? 'auth.busy' : 'tree.previewing')}</p> : retry ?
              <button className="primary" onClick={save}>{t(moving ? 'tree.retryMove' : 'tree.retrySave')}</button> :
              recheck ? <button className="primary" onClick={moving ? review : reloadPermissions}>
                {t(problem === 'load' ? 'auth.retry' : 'tree.recheck')}
              </button> : moving ? (
                <button className="primary disabled:opacity-50" onClick={preview ? save : review}
                  disabled={preview ? preview.expands && !accepted : target === undefined || sameTarget}>
                  {t(preview ? 'tree.confirmMove' : 'tree.previewMove')}
                </button>
              ) : active && (
                <button className="primary disabled:opacity-50" disabled={!setting || setting === active.setting}
                  onClick={save}>{t('tree.save')}</button>
              )}
          </div>
        </footer>
      </div>
    </dialog>
  );
}
