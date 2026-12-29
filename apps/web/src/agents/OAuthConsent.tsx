import { useEffect, useRef, useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import { agentAccess, type OAuthDecision, type OAuthPrompt, type OAuthRedirect, type PageSummary } from '@prism/contracts';
import { Preferences } from '@/components/Preferences';
import { PageList } from '@/documents/PageList';
import { useLanguage } from '@/hooks/useLanguage';
import { AgentFields } from './AgentFields';
import { request } from './api';

type Props = { uid: string; username: string; expired: () => void; dirty: boolean; temporary: boolean };

export function OAuthConsent({ uid, username, expired, dirty, temporary }: Props) {
  const { t } = useLanguage();
  const [prompt, setPrompt] = useState<OAuthPrompt & { callback: URL }>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [root, setRoot] = useState<PageSummary>();
  const [refresh, setRefresh] = useState(0);
  const [expanded, setExpanded] = useState(new Set<string>());
  const pending = useRef<AbortController | null>(null);
  const path = '/oauth/' + encodeURIComponent(uid);
  // The host is derived from the validated URI. Never use a registrant's display
  // name as proof of identity. Preserve the domain suffix in long default names.
  const hostname = prompt?.dynamic ? prompt.callback.hostname : '';
  const defaultName = hostname.length > 64 ? '…' + hostname.slice(-63) : hostname;

  useEffect(() => {
    const controller = new AbortController();
    void request<OAuthPrompt>(path, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      if (typeof data.clientId !== 'string' || !data.clientId || typeof data.redirectUri !== 'string'
          || !data.redirectUri || !agentAccess.includes(data.maxAccess)) throw new Error('invalid');
      const callback = new URL(data.redirectUri);
      if (data.dynamic !== undefined && (data.dynamic !== true || callback.protocol !== 'https:'
          || callback.username || callback.password || callback.origin === location.origin
          || callback.href !== data.redirectUri)) throw new Error('invalid');
      setPrompt({ ...data, callback });
    }).catch(reason => {
      if (controller.signal.aborted) return;
      if (reason instanceof Error && reason.message === 'expired') expired();
      setError(true);
    });
    return () => {
      controller.abort();
      pending.current?.abort();
    };
  }, [path, expired, attempt]);

  function toggle(id: string) {
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function decide(input: OAuthDecision) {
    if (!prompt || busy) return;
    setBusy(true);
    setError(false);
    const controller = new AbortController();
    pending.current = controller;
    try {
      const { redirect } = await request<OAuthRedirect>(path, controller.signal, input);
      if (controller.signal.aborted || location.hash !== '#oauth/' + uid) return;
      // Only continue the issuer's interaction. The client callback is display-only.
      const next = new URL(redirect, location.origin);
      const trusted = next.protocol === 'https:' || (next.protocol === 'http:' && next.hostname === '127.0.0.1');
      if (!trusted || next.origin !== location.origin || next.username || next.password
          || !/^\/auth\/[a-zA-Z0-9_-]{1,128}$/.test(next.pathname) || next.search || next.hash) throw new Error('invalid');
      location.replace(next.href);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (reason instanceof Error && reason.message === 'expired') expired();
      setError(true);
      setBusy(false);
    }
  }

  function approve(form: HTMLFormElement | null) {
    if (!prompt || !root || !form?.reportValidity()) return;
    const fields = new FormData(form);
    const name = fields.get('name');
    const access = agentAccess.find(value => value === fields.get('access'));
    if (typeof name !== 'string' || !(name.trim() || defaultName) || !access
        || agentAccess.indexOf(access) > agentAccess.indexOf(prompt.maxAccess)) return;
    void decide({ approve: true, rootId: root.id, name: name.trim() || defaultName, access });
  }

  return (
    <div className="min-h-screen">
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-6 py-4 md:px-10">
        <div className="flex items-center gap-2.5 text-xl font-bold tracking-tight text-ink">
          <img src="/favicon.svg" alt="" width={28} height={28} />Prism
        </div>
        <Preferences />
      </header>
      <main className="mx-auto max-w-[40rem] px-5 py-8 text-sm md:py-12">
        <h1 className="text-2xl font-semibold tracking-tight text-ink">{t('oauth.title')}</h1>
        <p className="mt-2 mb-5 wrap-anywhere text-muted">
          {t('oauth.account', { username })}
          {temporary && <span className="mt-1 block text-xs text-accent">{t('auth.testNotice')}</span>}
        </p>
        {!prompt && (error ? <div role="alert" className="mb-5 text-warning">
          {t('oauth.unavailable')}{' '}
          <button className="text-accent underline" onClick={() => { setError(false); setAttempt(n => n + 1); }}>
            {t('auth.retry')}
          </button>
        </div> : <p role="status" className="mb-5 text-muted">{t('pages.loading')}</p>)}
        {prompt && <>
          {prompt.dynamic && <section aria-labelledby="oauth-destination" className="mb-4 space-y-2 rounded-xl border border-warning p-4">
            <h2 id="oauth-destination" className="text-sm font-semibold text-warning">{t('oauth.unverified')}</h2>
            <p className="text-xs text-muted">{t('oauth.destination')}</p>
            <p dir="ltr" className="select-all font-mono text-lg font-semibold wrap-anywhere text-ink">{prompt.callback.host}</p>
            <p className="text-sm leading-6">{t('oauth.verifyDomain')}</p>
          </section>}
          <dl className="grid gap-x-4 rounded-xl border border-line bg-sidebar p-4 text-xs leading-5 sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-y-2">
            <dt className="text-muted">{t('oauth.client')}</dt>
            <dd dir="ltr" className="select-all font-mono wrap-anywhere text-ink">{prompt.clientId}</dd>
            <dt className="mt-2 text-muted sm:mt-0">{t('oauth.callback')}</dt>
            <dd dir="ltr" className="select-all font-mono wrap-anywhere text-ink">{prompt.redirectUri}</dd>
            <dt className="mt-2 text-muted sm:mt-0">{t('oauth.requested')}</dt>
            <dd className="font-medium text-ink">{t('agents.' + prompt.maxAccess)}</dd>
          </dl>
          {!prompt.dynamic && <p className="mt-3 leading-6 text-warning">{t('oauth.verify')}</p>}
          <form className="mt-6" onSubmit={event => event.preventDefault()}>
            <fieldset disabled={busy} className="flex min-w-0 flex-col gap-5">
              <fieldset className="min-w-0" aria-describedby="scope-warning">
                <legend className="font-medium text-ink">{t('oauth.choose')}</legend>
                <div className="mt-2 max-h-52 overflow-auto rounded-lg border border-line p-1">
                  <PageList parent={null} tree={{ current: root?.id ?? '', expanded, toggle, choose: setRoot }}
                    refresh={refresh} expired={expired} empty={<div className="space-y-2 p-3 leading-6">
                      <p>{t('oauth.empty')}</p>
                      <div className="flex flex-wrap gap-x-4 gap-y-2 text-accent">
                        <a href="/#new" target="_blank" rel="noopener noreferrer" className="hover:underline">{t('oauth.create')}</a>
                        <button type="button" className="hover:underline" onClick={() => setRefresh(n => n + 1)}>
                          {t('oauth.refresh')}
                        </button>
                      </div>
                    </div>} />
                </div>
                <p aria-live="polite" className="mt-2 wrap-anywhere font-medium text-accent">
                  {root && t('agents.subtree', { title: root.title })}
                </p>
                <p id="scope-warning" className="mt-1.5 text-xs leading-5 text-muted">{t('agents.warning')}</p>
              </fieldset>
              <AgentFields maxAccess={prompt.maxAccess} defaultName={defaultName} />
              {dirty && <p className="text-warning">{t('oauth.drafts')}</p>}
              {error && <p role="alert" className="text-warning">{t('oauth.failed')}</p>}
              <div className="flex flex-wrap items-center justify-end gap-3 border-t border-line pt-4">
                <button type="button" onClick={() => void decide({ approve: false })}
                  className="rounded-lg border border-line px-4 py-2 font-medium hover:bg-sidebar">{t('oauth.deny')}</button>
                <button type="button" disabled={!root || busy} onClick={event => approve(event.currentTarget.form)}
                  className="primary disabled:opacity-50">
                  <ShieldCheck size={16} />{t('oauth.allow')}
                </button>
              </div>
            </fieldset>
          </form>
        </>}
        {busy && <p role="status" className="mt-4 text-muted">{t('auth.busy')}</p>}
        <a href="#home" className="mt-4 inline-block text-accent hover:underline">{t('oauth.exit')}</a>
      </main>
    </div>
  );
}
