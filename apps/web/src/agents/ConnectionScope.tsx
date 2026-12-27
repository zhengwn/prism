import { useEffect, useState } from 'react';
import type { AgentConnection, AgentScope } from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { request } from './api';

type Props = { agent: AgentConnection; expired: () => void; close: () => void };

export function ConnectionScope({ agent, expired, close }: Props) {
  const { t } = useLanguage();
  const [scope, setScope] = useState<AgentScope>();
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void request<AgentScope>('/agents/' + encodeURIComponent(agent.id) + '/scope', controller.signal)
      .then(result => {
        if (controller.signal.aborted) return;
        if (result.agentId !== agent.id) throw new Error();
        setScope(result);
      }).catch(error => {
        if (controller.signal.aborted) return;
        if (error instanceof Error && error.message === 'expired') expired();
        else setFailed(true);
      });
    return () => controller.abort();
  }, [agent.id, expired, reload]);

  function refresh() {
    setScope(undefined);
    setFailed(false);
    setReload(value => value + 1);
  }

  if (failed) return <p role="alert" className="w-full text-warning">{t('agents.scopeFailed')}{' '}
    <button className="underline" onClick={refresh}>{t('auth.retry')}</button>
  </p>;
  if (!scope) return <p role="status" className="w-full text-muted">{t('pages.loading')}</p>;
  return <section className="w-full min-w-0 space-y-2 rounded-xl bg-sidebar p-4 text-xs leading-5 wrap-anywhere"
    aria-label={t('agents.currentScope')}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="font-semibold text-ink">{t('agents.visible', { total: scope.visibleDocuments })}</h4>
      <button className="text-accent hover:underline" onClick={refresh}>{t('agents.refreshScope')}</button>
    </div>
    {agent.oauthClientId && <p className="text-muted">{t('agents.tokenLimit')}</p>}
    {scope.documents.length > 0 && <>
      <p className="text-muted">{t('agents.inheritScope')}</p>
      <ul className="divide-y divide-line">
        {scope.documents.map(doc => <li className="py-1.5" key={doc.id}>
          <a className="text-accent hover:underline" href={'#doc/' + doc.id} onClick={close}>
            <bdi>{doc.title}</bdi> · <bdi title={doc.id}>{doc.id.slice(0, 8)}</bdi>
          </a>
          <p>{t(doc.entry ? 'agents.entry' : 'agents.exception')}{' · '}
            {t(doc.access === 'none' ? 'tree.none' : 'agents.' + (agent.suggestOnly ? 'suggest' : doc.access))}
            {doc.following > 0 && ' · ' + t('agents.following', { total: doc.following })}</p>
        </li>)}
      </ul>
    </>}
    <h4 className="font-semibold text-ink">{t('agents.sharedSources', { total: scope.sources.length })}</h4>
    {scope.sources.length > 0 && <ul className="space-y-1">
      {scope.sources.map(source => <li key={source.id}>
        <a className="text-accent hover:underline" href={'#source/' + source.id} onClick={close}>
          <bdi>{source.title}</bdi> · <bdi title={source.id}>{source.id.slice(0, 8)}</bdi>
        </a>{' · '}{t('sources.' + source.access)}
      </li>)}
    </ul>}
    <h4 className="font-semibold text-ink">{t('agents.sharedTemplates', { total: scope.templates.length })}</h4>
    {scope.templates.length > 0 && <ul>
      {scope.templates.map(item => <li key={item.id}>
        <bdi>{item.name}</bdi> · <bdi title={item.id}>{item.id.slice(0, 8)}</bdi> · {t('history.version', { version: item.version })}
      </li>)}
    </ul>}
    <h4 className="font-semibold text-ink">{t('agents.sharedSkills', { total: scope.skills.length })}</h4>
    {scope.skills.length > 0 && <ul>
      {scope.skills.map(item => <li key={item.id}>
        <bdi>{item.name}</bdi> · <bdi title={item.id}>{item.id.slice(0, 8)}</bdi> · {t('skills.release', { release: item.release })}
      </li>)}
    </ul>}
  </section>;
}
