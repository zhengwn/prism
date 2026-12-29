import { useState, type FormEvent } from 'react';
import { ArrowRight, Check, Copy } from 'lucide-react';
import { passwordLimits, usernameLimit, type AuthAction, type OwnerSetup } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import type { useSession } from '@/auth/useSession';

function CodeCommand({ action, deployment }: { action: 'setup' | 'recover'; deployment: Exclude<OwnerSetup, 'ubuntu'> | undefined }) {
  const { t } = useLanguage();
  const choices = deployment === 'compose' ? ['docker', 'terminal'] as const
    : deployment ? [] as const : ['source', 'docker', 'terminal'] as const;
  const [selection, setSelection] = useState<typeof choices[number]>();
  const method = selection ?? choices[0] ?? deployment;
  const [feedback, setFeedback] = useState('');
  const ownerCommand = 'node apps/server/dist/owner.js ' + action;
  const command = method === 'installer' ? 'sh prism.sh ' + action
    : method === 'docker' ? 'docker compose exec prism ' + ownerCommand
    : method === 'terminal' ? ownerCommand
    : 'pnpm owner:' + (action === 'setup' ? 'init' : 'recover');
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setFeedback('copied');
    } catch {
      setFeedback('copyFailed');
    }
  }
  const instructions = (
    <>
      {choices.length > 0 && <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1">
        {choices.map(choice => (
          <button key={choice} type="button" aria-pressed={method === choice}
            className="border-b-2 border-transparent pb-1 text-muted aria-pressed:border-accent aria-pressed:font-medium aria-pressed:text-accent"
            onClick={() => { setSelection(choice); setFeedback(''); }}>
            {t(deployment === 'compose' && choice === 'docker' ? 'auth.host' : 'auth.' + choice)}
          </button>
        ))}
      </div>}
      <p className="mb-2 text-xs leading-5 text-muted">
        {t(method === 'installer' ? 'auth.kitDirectory' : method === 'terminal' ? 'auth.containerDirectory'
          : method === 'docker' ? 'auth.composeDirectory' : 'auth.projectDirectory')}
      </p>
      <div className="flex items-center justify-between gap-2">
        <code className="select-all wrap-break-word text-[13px] text-ink">{command}</code>
        <button type="button" aria-label={t('auth.copy')} onClick={copy}
          className="rounded-md p-2 text-muted hover:bg-selected hover:text-accent">
          {feedback === 'copied' ? <Check size={16} /> : <Copy size={16} />}
        </button>
      </div>
      {feedback && <p aria-live="polite" className="text-xs text-muted">{t('auth.' + feedback)}</p>}
    </>
  );
  const panel = 'rounded-xl border border-line bg-sidebar px-4 py-3 text-sm font-normal';
  if (deployment === 'installer' && action === 'setup') return (
    <details className={panel}>
      <summary className="cursor-pointer font-medium text-accent">{t('auth.needSetupCode')}</summary>
      <p className="mt-3 mb-1 text-xs leading-5 text-muted">{t('auth.replaceSetupCode')}</p>
      {instructions}
    </details>
  );
  return <section className={panel}>{instructions}</section>;
}

const field = 'mt-1.5 w-full rounded-lg border border-line bg-paper px-3 py-2.5 text-base font-normal text-ink focus:border-accent';
export function OwnerForm({ auth }: { auth: ReturnType<typeof useSession> }) {
  const { t } = useLanguage();
  const { session, busy, error, setError, run } = auth;
  const [recover, setRecover] = useState(false);
  const action: AuthAction = session?.state === 'setup' ? 'setup' : recover ? 'recover' : 'login';
  const settingPassword = action !== 'login';

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const password = String(fields.get('password'));
    const length = [...password].length;
    if (length > passwordLimits.max || (settingPassword && length < passwordLimits.min)) return setError('length');
    if (settingPassword && password !== fields.get('confirm')) return setError('mismatch');
    void run(action, {
      ...(action !== 'recover' && { username: fields.get('username') }), password,
      ...(settingPassword && { code: fields.get('code') }),
    });
  }

  if (!session) return error ? (
    <div className="text-center">
      <p role="alert">{t('auth.' + error)}</p>
      <button type="button" className="mt-4 text-accent" onClick={() => run('session')}>{t('auth.retry')}</button>
    </div>
  ) : <p className="text-center text-muted">{t('auth.checking')}</p>;

  const setup = session.state === 'authenticated' ? undefined : session.ownerSetup;
  const deployment = setup === 'ubuntu' ? 'installer' : setup;
  const kitSetup = deployment === 'installer' && action === 'setup';
  return (
    <form method="post" key={action} onSubmit={submit} className="w-full max-w-[24rem]">
      <h1 className="text-3xl font-semibold tracking-tight text-ink">{t('auth.' + action + 'Title')}</h1>
      <p className="mb-6 mt-2 text-sm leading-6 text-muted">
        {t(session.temporary ? 'auth.testHint' : kitSetup ? 'auth.kitSetupHint' : 'auth.' + action + 'Hint')}
      </p>
      <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4 text-sm font-medium text-body">
        {settingPassword && <>
          {!kitSetup && <CodeCommand action={action} deployment={deployment} />}
          <label>{t('auth.code')}
            <input className={field} name="code" type="password" autoComplete="one-time-code" required />
          </label>
          {kitSetup && <CodeCommand action={action} deployment={deployment} />}
        </>}
        {action !== 'recover' && <label>{t('auth.username')}
          <input className={field} name="username" autoComplete="username" maxLength={usernameLimit} required />
        </label>}
        <label>{t(settingPassword ? 'auth.newPassword' : 'auth.password')}
          <input className={field} name="password" type="password" required
            autoComplete={settingPassword ? 'new-password' : 'current-password'}
            aria-describedby={settingPassword ? 'password-length' : undefined} />
        </label>
        {settingPassword && <>
          <p id="password-length" className="-mt-2 text-xs font-normal text-muted">{t('auth.length', passwordLimits)}</p>
          <label>{t('auth.confirm')}
            <input className={field} name="confirm" type="password" autoComplete="new-password" required />
          </label>
        </>}
        {error && <p className="text-warning" role="alert">{t('auth.' + error, passwordLimits)}</p>}
        <button type="submit" className="mt-1 flex items-center justify-center gap-2 rounded-lg bg-accent px-4 py-3 font-semibold text-paper hover:opacity-90 disabled:opacity-60">
          {t(busy ? 'auth.busy' : 'auth.' + action)}<ArrowRight size={16} />
        </button>
        {action !== 'setup' && !session.temporary && <button type="button" className="self-center py-1 text-accent hover:underline"
          onClick={() => { setError(''); setRecover(!recover); }}>{t(recover ? 'auth.back' : 'auth.forgot')}</button>}
      </fieldset>
    </form>
  );
}
