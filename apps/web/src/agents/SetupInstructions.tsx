import { useEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { agentAccess, type AgentAccess } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';

// Pass only the verified endpoint, never the directory, page or issued credential.
export function SetupInstructions({ endpoint, apiKeyMode = false }: { endpoint: string | null; apiKeyMode?: boolean }) {
  const { t } = useLanguage();
  const [purpose, setPurpose] = useState<AgentAccess>('read');
  const [status, setStatus] = useState<'idle' | 'copied' | 'manual'>('idle');
  const copyAttempt = useRef(0);
  const preview = useRef<HTMLDetailsElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const cloud = endpoint?.startsWith('https:');
  const scope = agentAccess.slice(0, agentAccess.indexOf(purpose) + 1).map(access => 'prism:' + access).join(' ');
  const permission = t('agents.' + purpose);
  const [text, hint] = endpoint === null ? [t('agents.setup.prepare'), t('agents.setup.off')] :
    !cloud ? [t('agents.setup.instructions', { endpoint }), t('agents.setup.hint')] :
    apiKeyMode ? [t('agents.setup.keyInstructions', { endpoint }), t('agents.setup.keyHint')] :
    [t('agents.setup.cloudInstructions', { endpoint, permission, scope }), t('agents.setup.cloudHint', { permission })];

  useEffect(() => {
    if (status !== 'copied') return;
    const timer = window.setTimeout(() => setStatus('idle'), 3000);
    return () => window.clearTimeout(timer);
  }, [status]);

  function choose(access: AgentAccess) {
    if (access === purpose) return;
    // A clipboard request for the previous instructions may still be pending.
    copyAttempt.current++;
    setStatus('idle');
    setPurpose(access);
  }

  async function copy() {
    const attempt = ++copyAttempt.current;
    try {
      await navigator.clipboard.writeText(text);
      if (attempt === copyAttempt.current) setStatus('copied');
    } catch {
      if (attempt !== copyAttempt.current) return;
      setStatus('manual');
      if (preview.current) preview.current.open = true;
      field.current?.focus();
      field.current?.select();
    }
  }

  const label = endpoint === null ? t('agents.setup.copyPreparation') : t('agents.setup.copy');
  return (
    <section className="mb-5 space-y-2 rounded-xl bg-sidebar p-4" aria-labelledby="agent-setup-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="agent-setup-title" className="font-semibold text-ink">
          {endpoint === null ? t('pages.mcpOff') : cloud && !apiKeyMode ? t('agents.setup.purpose') : t('agents.setup.title')}
        </h3>
        {cloud && !apiKeyMode && <div role="group" aria-labelledby="agent-setup-title"
          className="flex max-w-full flex-wrap gap-1 rounded-lg bg-paper p-1">
          {agentAccess.map(access => <button key={access} type="button" aria-pressed={access === purpose}
            onClick={() => choose(access)}
            className="flex-auto rounded-md px-2 py-1.5 text-muted hover:text-accent aria-pressed:bg-selected aria-pressed:font-medium aria-pressed:text-accent">
            {t('agents.setup.' + access)}
          </button>)}
        </div>}
        <button type="button" className="primary" onClick={copy} aria-label={label}
          onBlur={() => { if (status === 'copied') setStatus('idle'); }}>
          {status === 'copied' ? <Check size={16} /> : <Copy size={16} />}
          <span aria-live="polite">{status === 'copied' ? t('agents.setup.copied') : label}</span>
        </button>
      </div>
      <p className="text-xs leading-5 text-muted" aria-live="polite">{hint}</p>
      {status === 'manual' && <p role="alert" className="text-xs leading-5 text-warning">{t('agents.setup.manual')}</p>}
      <details ref={preview}>
        <summary className="cursor-pointer text-xs font-medium text-accent">{t('agents.setup.preview')}</summary>
        <textarea ref={field} aria-label={t('agents.setup.preview')} readOnly value={text} rows={6}
          className="mt-2 block max-h-[40dvh] w-full field-sizing-content rounded-lg border border-line bg-paper p-2 text-sm leading-6 text-ink" />
      </details>
    </section>
  );
}
