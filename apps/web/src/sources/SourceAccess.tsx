import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, LockKeyhole, X } from 'lucide-react';
import { agentAccess, type EffectiveAccess, type SourcePermissionChange } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { savePermission, sourcePermissions } from './api';
import { useSourceData, writeProblem } from './useSourceData';

type Props = { id: string; title: string; expired: () => void; close: () => void };
const field = 'mt-1.5 w-full rounded-lg border border-line bg-paper px-3 py-2 text-ink';

export function SourceAccess({ id, title, expired, close }: Props) {
  const { t } = useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const load = useCallback((signal: AbortSignal) => sourcePermissions(id, signal), [id]);
  const { data, error, retry } = useSourceData(load, expired);
  const [selected, setSelected] = useState('');
  const [choice, setChoice] = useState<EffectiveAccess>();
  const [repeat, setRepeat] = useState<SourcePermissionChange>();
  const [problem, setProblem] = useState<ReturnType<typeof writeProblem>>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const agent = data?.items.find(item => item.agentId === selected) ?? data?.items[0];
  const access = choice ?? agent?.effective;
  const stale = problem === 'conflict' || problem === 'missing';
  const options = agent ? ['none', ...agentAccess.slice(0, agentAccess.indexOf(agent.access) + 1)] as const : [];

  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => {
      pending.current?.abort();
      modal.close();
    };
  }, []);

  function finish() {
    if (!busy && (!repeat || window.confirm(t('sources.abandon')))) close();
  }

  async function save() {
    if (!data || !agent || !access || stale || pending.current) return;
    const input = repeat ?? {
      agentId: agent.agentId, access, requestId: crypto.randomUUID(),
      baseVersion: data.baseVersion, sourceVersion: data.sourceVersion,
    };
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setProblem(undefined);
    try {
      await savePermission(id, input, controller.signal);
      if (controller.signal.aborted) return;
      setRepeat(undefined);
      setSaved(true);
      setSelected(agent.agentId);
      setChoice(undefined);
      retry();
    } catch (reason) {
      if (controller.signal.aborted) return;
      const error = writeProblem(reason, expired);
      setProblem(error);
      setRepeat(error === 'unknown' ? input : undefined);
    } finally {
      pending.current = null;
      setBusy(false);
    }
  }

  return <dialog ref={dialog} aria-labelledby="source-permissions" onCancel={e => { e.preventDefault(); finish(); }}
    className="m-auto max-h-[90vh] w-[min(32rem,94vw)] rounded-2xl border border-line bg-paper text-sm text-body shadow-xl backdrop:bg-scrim">
    <header className="flex items-center gap-3 border-b border-line px-5 py-3">
      <LockKeyhole size={18} className="text-accent" />
      <h2 id="source-permissions" className="flex-1 text-base font-semibold text-ink">{t('sources.permissions')}</h2>
      <button type="button" aria-label={t('sources.closePermissions')} className="rounded-lg p-2 hover:bg-sidebar"
        onClick={finish} disabled={busy}><X size={18} /></button>
    </header>
    <div className="space-y-4 p-5">
      <p className="wrap-anywhere font-medium text-ink"><bdi>{title}</bdi></p>
      <p className="text-xs leading-5 text-muted">{t('sources.permissionsHint')}</p>
      {error ? <p role="alert" className="text-warning">{t('sources.' + error)}{' '}
        <button type="button" className="underline" onClick={retry}>{t('auth.retry')}</button>
      </p> : !data ? <p role="status">{t('pages.loading')}</p> : !agent ? <p>{t('sources.noAgents')}</p> : <>
        <fieldset disabled={busy || Boolean(repeat) || stale} className="min-w-0 space-y-4">
          <label className="block">{t('sources.agent')}
            <select className={field} value={agent.agentId} onChange={event => {
              setSelected(event.target.value);
              setChoice(undefined);
              setSaved(false);
              setProblem(undefined);
            }}>
              {data.items.map(item => <option value={item.agentId} key={item.agentId}>
                {item.name}{' · '}{item.agentId.slice(0, 8)}{' · '}{t('sources.' + item.effective)}
              </option>)}
            </select>
          </label>
          <label className="block">{t('sources.level')}
            <select className={field} value={access} onChange={event => {
              setChoice(options.find(option => option === event.target.value));
              setSaved(false);
              setProblem(undefined);
            }}>
              {options.map(option => <option key={option} value={option}>{t('sources.' + option)}</option>)}
            </select>
          </label>
          <p className="text-xs leading-5 text-muted">{t('sources.cap', { access: t('agents.' + agent.access) })}</p>
        </fieldset>
        {saved && <p role="status" className="text-accent">{t('sources.permissionsSaved')}</p>}
        {problem && <p role="alert" className="text-warning">{t(stale ? 'sources.permissionsChanged' : 'sources.' + problem)}</p>}
        <div className="flex justify-end border-t border-line pt-4">
          {stale ? <button type="button" className="text-accent" onClick={() => {
            setChoice(undefined);
            setProblem(undefined);
            retry();
          }}>{t('sources.reload')}</button> :
            <button type="button" className="primary" disabled={busy || access === agent.effective} onClick={save}>
              <Check size={15} />{t(busy ? 'pages.saving' : repeat ? 'sources.retrySave' : 'sources.savePermissions')}
            </button>}
        </div>
      </>}
    </div>
  </dialog>;
}
