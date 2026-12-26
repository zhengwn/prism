import { useCallback } from 'react';
import type { SkillContent } from '@prism/contracts';
import { useItem, useList } from './useSkillData';
import { useLanguage } from '@/hooks/useLanguage';
import { findPages } from '@/documents/api';
import { listTemplates, readTemplate } from '@/documents/templateApi';
import { readOrigin } from '@/sources/api';
import { field, ListActions, type Session } from './Data';
import { skillAgents } from './api';

async function parents(after: string | null, signal: AbortSignal) {
  const { items, next } = await findPages('', after, signal);
  return {
    items: items.map(({ id, title, path }) => ({ id, name: [...path.map(item => item.title), title].join(' / ') })),
    next,
  };
}

type Target = 'parentId' | 'templateId';
export function ChooseTarget({ kind, value, choose, expired }: Session & {
  kind: Target; value: string | undefined; choose: (id: string) => void;
}) {
  const { t } = useLanguage();
  const options = useList(kind === 'parentId' ? parents : listTemplates, expired);
  return <div className="min-w-0">
    <label className="block">{t('skills.' + kind)}
      <select className={field} value={value ?? ''} onChange={event => choose(event.target.value)}>
        <option value="">{t('skills.none')}</option>
        {value && !options.items?.some(item => item.id === value) && <option value={value}>{value}</option>}
        {options.items?.map(({ id, name }) => <option key={id} value={id}>{name} · {id.slice(0, 8)}</option>)}
      </select>
    </label>
    <ListActions {...options} />
  </div>;
}

function Reference({ kind, id, expired }: Session & { kind: Target; id: string }) {
  const { t } = useLanguage();
  const load = useCallback(async (signal: AbortSignal) => kind === 'parentId'
    ? (await readOrigin(id, signal)).title : (await readTemplate(id, undefined, signal)).name, [id, kind]);
  const { data, failed, retry } = useItem(load, expired);
  return <p className="text-xs leading-5 text-muted">
    {t('skills.' + kind)} · {failed ? <button className="text-warning underline" onClick={retry}>
      {t('skills.unavailable')}
    </button> : <bdi>{data ?? t('pages.loading')}</bdi>} · <bdi>{id}</bdi>
  </p>;
}

export function Rule({ item, expired }: Session & { item: SkillContent }) {
  return <div className="min-w-0 space-y-3 rounded-xl border border-line bg-paper p-4 wrap-anywhere">
    <h2 className="text-lg font-semibold text-ink"><bdi>{item.name}</bdi></h2>
    <p><bdi>{item.description}</bdi></p>
    {item.parentId && <Reference key={item.parentId} kind="parentId" id={item.parentId} expired={expired} />}
    {item.templateId && <Reference key={item.templateId} kind="templateId" id={item.templateId} expired={expired} />}
    <pre tabIndex={0} className="max-h-[50vh] overflow-auto rounded-lg bg-sidebar p-4 font-mono text-sm leading-6 whitespace-pre-wrap wrap-anywhere">
      {item.body}
    </pre>
  </div>;
}

export function Readers({ expired, selected, change }: Session & {
  selected: string[]; change?: (ids: string[]) => void;
}) {
  const { t } = useLanguage();
  const { data, failed, retry } = useItem(skillAgents, expired);
  const visible = change ? data : data?.filter(agent => selected.includes(agent.id));
  return <fieldset className="min-w-0 space-y-2">
    <legend className="mb-2 font-semibold text-ink">{t(change ? 'skills.choose' : 'skills.readers')}</legend>
    {failed ? <button className="text-warning underline" onClick={retry}>{t('skills.unavailable')}</button> :
      !visible ? <p role="status">{t('pages.loading')}</p> : !visible.length ?
        <p className="text-muted">{t(change ? 'skills.noAgents' : 'skills.none')}</p> :
        visible.map(({ id, name }) => {
          const Reader = change ? 'label' : 'p';
          return <Reader key={id} className="flex items-start gap-2 text-sm wrap-anywhere">
            {change && <input type="checkbox" className="mt-1 accent-accent" checked={selected.includes(id)}
              onChange={event => change(event.target.checked ? [...selected, id] : selected.filter(item => item !== id))} />}
            <bdi>{name}</bdi>
            <bdi className="text-xs leading-5 text-muted" title={id}>{id.slice(0, 8)}</bdi>
          </Reader>;
        })}
  </fieldset>;
}
