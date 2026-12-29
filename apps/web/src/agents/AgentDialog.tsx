import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Bot, Check, Copy, KeyRound, X } from 'lucide-react';
import type { AgentConnection, AgentDirectory, IssuedKey, LibraryPage } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { AgentFields } from './AgentFields';
import { ConnectionScope } from './ConnectionScope';
import { SetupInstructions } from './SetupInstructions';
import { agentLabel } from './identity';
import { request } from './api';

// Use the API origin supplied by Prism. The Web address can have a different port
// and can contain document IDs, query parameters or OAuth state.
function validEndpoint(endpoint: string) {
  try {
    const url = new URL(endpoint);
    return endpoint === url.origin + '/mcp'
      && (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'));
  } catch {
    return false;
  }
}

function CopyValue({ label, value }: { label: string; value: string }) {
  const { t } = useLanguage();
  const [state, setState] = useState<'copy' | 'copied' | 'manual'>('copy');
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState('copied');
    } catch {
      setState('manual');
    }
  }
  return (
    <div className="mt-3">
      <p className="mb-1 text-xs font-medium text-muted">{label}</p>
      <div className="flex items-center gap-2 rounded-lg border border-line bg-paper px-3 py-2">
        <code className="min-w-0 flex-1 select-all break-all text-xs text-ink">{value}</code>
        <button type="button" className="flex items-center gap-1 text-xs text-accent"
          aria-label={t('agents.copyLabel', { label })} onClick={copy}
          onBlur={() => { if (state === 'copied') setState('copy'); }}>
          {state === 'copied' ? <Check size={14} /> : <Copy size={14} />}{t('agents.' + state)}
        </button>
      </div>
    </div>
  );
}

interface Props {
  enabled: boolean;
  refresh: number;
  page: LibraryPage | undefined;
  onClose: () => void;
  expired: () => void;
}

export function AgentDialog({ enabled, refresh, page, onClose, expired }: Props) {
  const { t } = useLanguage();
  const dialog = useRef<HTMLDialogElement>(null);
  const [directory, setDirectory] = useState<AgentDirectory>();
  const [issued, setIssued] = useState<IssuedKey>();
  const [expanded, setExpanded] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'failed' | 'loadFailed' | 'invalidEndpoint'>();
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState<string>();
  // A browser approval can finish in another tab. Defer any intervening refresh
  // until mutations finish and the owner has saved a newly issued key.
  const generation = refresh + ':' + reload;
  const loading = enabled && !busy && !issued && error !== 'failed' && loaded !== generation;
  const blocked = busy || loading || Boolean(error);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    if (!loading) return;
    const controller = new AbortController();
    void request<AgentDirectory>('/agents', controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setLoaded(generation);
      if (!validEndpoint(result?.endpoint)) setError('invalidEndpoint');
      else if (!Array.isArray(result.items)) setError('loadFailed');
      else {
        setDirectory(result);
        setError(undefined);
      }
    }, reason => {
      if (controller.signal.aborted) return;
      if (reason.message === 'expired') expired();
      setLoaded(generation);
      setError('loadFailed');
    });
    return () => controller.abort();
  }, [loading, generation, expired]);

  async function submit(action: 'create' | 'rotate' | 'revoke', id: string, input: object) {
    if (blocked || !directory) return;
    setBusy(true);
    setError(undefined);
    try {
      const path = action === 'create' ? '' : '/' + encodeURIComponent(id) + '/' + action;
      const response = await request<IssuedKey | AgentConnection>('/agents' + path, AbortSignal.timeout(10000), input);
      const connection = 'connection' in response ? response.connection : response;
      setExpanded(undefined);
      setDirectory({ ...directory, items: [connection, ...directory.items.filter(item => item.id !== connection.id)] });
      if ('apiKey' in response) setIssued(response);
    } catch (reason) {
      if (reason instanceof Error && reason.message === 'expired') expired();
      setError('failed');
    } finally {
      setBusy(false);
    }
  }

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!page) return;
    const fields = new FormData(event.currentTarget);
    void submit('create', '', { rootId: page.id, name: fields.get('name'), access: fields.get('access') });
  }

  function manage(action: 'rotate' | 'revoke', item: AgentConnection) {
    const prompt = (item.rootTrashed ? 'trash.' : 'agents.') + action + 'Confirm';
    if (window.confirm(t(prompt, { name: agentLabel(item.name, item.id), title: item.rootTitle }))) {
      void submit(action, item.id, {});
    }
  }

  const keySetup = page ? <form onSubmit={create} className="mb-6">
    <h3 className="font-semibold text-ink">{t('agents.scope')}</h3>
    <p className="mt-2 break-all rounded-lg bg-sidebar p-3 font-medium">{t('agents.subtree', { title: page.title })}</p>
    <p className="mt-2 text-xs leading-5 text-muted">{t('agents.warning')}</p>
    <fieldset disabled={busy} className="mt-4 flex flex-col gap-4">
      <AgentFields allowSuggestions />
      <button className="primary self-start disabled:opacity-50" disabled={blocked} type="submit">{t('agents.createKey')}</button>
    </fieldset>
  </form> : <p className="mb-5 leading-6">{t('agents.choose')}</p>;

  const refreshList = <button type="button" disabled={busy || loading} aria-busy={loading}
    className="text-accent hover:underline disabled:opacity-50"
    onClick={() => { setError(undefined); setReload(n => n + 1); }}>
    {t('agents.reload')}
  </button>;

  return (
    <dialog ref={dialog} aria-labelledby="agents-title" className="m-auto max-h-[90vh] w-[min(38rem,94vw)] rounded-2xl border border-line bg-paper text-sm text-body shadow-xl backdrop:bg-scrim"
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
      <header className="flex items-center gap-3 border-b border-line px-6 py-4">
        <Bot className="text-accent" size={21} />
        <h2 id="agents-title" className="flex-1 text-lg font-semibold text-ink">{t('agents.manage')}</h2>
        <button onClick={onClose} disabled={busy} aria-label={t('agents.close')} className="rounded-lg p-2 hover:bg-sidebar"><X size={18} /></button>
      </header>
      <div className="p-6">
        {error && <p role="alert" className="mb-4 text-warning">
          {error === 'invalidEndpoint' ? t('agents.setup.invalid') : error === 'failed' ? t('agents.failed') :
            directory ? t('agents.stale') : t('agents.loadFailed')}{' '}
          {refreshList}
        </p>}
        {!enabled ? <SetupInstructions endpoint={null} /> : directory && error !== 'invalidEndpoint' ?
          <SetupInstructions key={issued?.connection.id ?? 'setup'} endpoint={directory.endpoint} apiKeyMode={Boolean(issued)} /> :
          !error && <p>{t('pages.loading')}</p>}
        {directory && issued ? (
          <section>
            <h3 className="flex items-center gap-2 font-semibold text-ink"><KeyRound size={16} />{t('agents.ready')}</h3>
            <p className="mt-2 wrap-anywhere">
              <bdi>{agentLabel(issued.connection.name, issued.connection.id)}</bdi> · {issued.connection.rootTrashed ? t('trash.initial') :
                t('agents.initial') + ' ' + issued.connection.rootTitle}
              {' · '}{t('agents.maximum', { access: t('agents.' + (issued.connection.suggestOnly ? 'suggest' : issued.connection.access)) })}
            </p>
            <p className="mt-4 rounded-lg bg-selected p-3 leading-6 text-accent">{t('agents.once')}</p>
            <CopyValue label={t('agents.endpoint')} value={directory.endpoint} />
            <CopyValue label={t('agents.key')} value={issued.apiKey} />
            <p className="mt-3 text-xs leading-5 text-muted">{t('agents.transport')}</p>
            <p className="mt-1 text-xs leading-5 text-muted">{t('agents.officialSkill')}</p>
            <button className="primary mt-5" onClick={() => setIssued(undefined)}>{t('agents.done')}</button>
          </section>
        ) : directory && <>
          {directory.endpoint.startsWith('https:') ? <details className="mb-4">
            <summary className="cursor-pointer font-medium text-accent">{t('agents.setup.apiFallback')}</summary>
            <p className="my-3 text-xs leading-5 text-muted">{t('agents.setup.apiHint')}</p>
            {keySetup}
          </details> : keySetup}
          {!busy && <a className="mb-5 inline-block text-accent hover:underline" href="#skills" onClick={onClose}>
            {t('skills.manage')}
          </a>}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-5">
            <h3 className="font-semibold text-ink">{t('agents.all')}</h3>
            {!error && refreshList}
          </div>
          {!directory.items.length && <p className="mt-3 text-muted">{t('agents.empty')}</p>}
          {directory.items.map(item => <div key={item.id} className="mt-4 flex flex-wrap items-center justify-between gap-3"
            role="group" aria-label={agentLabel(item.name, item.id)}>
            <div className="min-w-0 flex-[1_1_12rem]">
              <p className="wrap-anywhere font-medium text-ink"><bdi title={item.id}>{agentLabel(item.name, item.id)}</bdi></p>
              {item.oauthClientId && <p className="mt-1 wrap-anywhere text-xs text-muted">
                {t('oauth.label')} · <bdi dir="ltr">{item.oauthClientId}</bdi>
              </p>}
              <p className="mt-1 wrap-anywhere text-xs text-muted">
                {item.rootTrashed ? <span>{t('trash.initial')}</span> : <>
                  {t('agents.initial')}{' '}
                  <a href={'#doc/' + item.rootId} onClick={onClose} className="hover:underline">{item.rootTitle}</a>
                </>}
                {' · '}{t('agents.maximum', { access: t('agents.' + (item.suggestOnly ? 'suggest' : item.access)) })}
              </p>
            </div>
            {item.revokedAt !== null ? <span className="text-xs text-muted">{t('agents.revoked')}</span> : <>
              <button disabled={blocked} aria-expanded={expanded === item.id} className="text-accent hover:underline"
                onClick={() => setExpanded(expanded === item.id ? undefined : item.id)}>{t('agents.currentScope')}</button>
              {!item.oauthClientId && <button disabled={blocked} className="text-accent hover:underline"
                onClick={() => manage('rotate', item)}>{t('agents.rotate')}</button>}
              <button disabled={blocked} className="text-warning hover:underline" onClick={() => manage('revoke', item)}>{t('agents.revoke')}</button>
              {expanded === item.id && <ConnectionScope agent={item} expired={expired} close={onClose} />}
            </>}
          </div>)}
          {error !== 'invalidEndpoint' && <CopyValue label={t('agents.endpoint')} value={directory.endpoint} />}
        </>}
      </div>
    </dialog>
  );
}
