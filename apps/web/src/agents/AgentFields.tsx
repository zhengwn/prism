import { agentAccess, type AgentAccess } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';

export function AgentFields({ maxAccess = 'write', allowSuggestions = false }: { maxAccess?: AgentAccess; allowSuggestions?: boolean }) {
  const { t } = useLanguage();
  const choices = allowSuggestions ? ['read', 'suggest', 'create', 'write'] :
    agentAccess.slice(0, agentAccess.indexOf(maxAccess) + 1);
  return <>
    <label className="font-medium">{t('agents.name')}
      <input name="name" required maxLength={64} pattern=".*\S.*" placeholder={t('agents.placeholder')}
        className="mt-1.5 w-full rounded-lg border border-line bg-paper px-3 py-2 font-normal text-ink" />
    </label>
    <fieldset className="space-y-2">
      <legend className="font-medium">{t('agents.permissions')}</legend>
      {choices.map(access => <label key={access} className="flex cursor-pointer items-start gap-2 leading-5">
        <input className="mt-1 accent-accent" type="radio" name="access" value={access} defaultChecked={access === 'read'} />
        <span>{t('agents.' + access)}<span className="ml-2 text-xs text-muted">{t('agents.' + access + 'Hint')}</span></span>
      </label>)}
    </fieldset>
  </>;
}
