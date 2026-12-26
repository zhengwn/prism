import { useEffect, useState } from 'react';
import { FileStack, Plus, X } from 'lucide-react';
import {
  metadataLimits as limits, type PageMetadata, type PageWrite, type Property, type Template, type TemplateRef,
} from '@prism/contracts';
import { useLanguage } from '@/hooks/useLanguage';
import { Templates } from './Templates';
import { readTemplate } from './templateApi';

function TemplateSource({ template }: { template: TemplateRef }) {
  const { t } = useLanguage();
  const [name, setName] = useState<Pick<Template, 'id' | 'version' | 'name'>>();
  useEffect(() => {
    const controller = new AbortController();
    void readTemplate(template.id, template.version, controller.signal).then(item => {
      if (!controller.signal.aborted) setName({ id: item.id, version: item.version, name: item.name });
    }, () => { /* Keep the stable reference visible when the optional title lookup fails. */ });
    return () => controller.abort();
  }, [template.id, template.version]);
  const label = name?.id === template.id && name.version === template.version ? name.name : template.id.slice(0, 8);
  return <span className="inline-flex max-w-full items-center gap-1.5 text-xs wrap-anywhere text-muted" title={template.id}>
    <FileStack className="shrink-0" size={14} />{t('metadata.source', { id: label, version: template.version })}
  </span>;
}

export function Metadata({ value }: { value: PageMetadata }) {
  const { t } = useLanguage();
  const { tags = [], properties = [], template } = value;
  if (!tags.length && !properties.length && !template) return null;
  return (
    <section aria-label={t('metadata.title')} className="mb-6 min-w-0 space-y-3 text-sm">
      {template && <TemplateSource template={template} />}
      {tags.length > 0 && <ul aria-label={t('metadata.tags')} className="flex flex-wrap gap-1.5">
        {tags.map(tag => <li key={tag} className="max-w-full rounded-md bg-selected px-2 py-1 text-xs wrap-anywhere text-accent">
          <bdi>{tag}</bdi>
        </li>)}
      </ul>}
      {properties.length > 0 && <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-4 gap-y-2 wrap-anywhere">
        {properties.map(item => <div key={item.name} className="contents">
          <dt className="text-muted"><bdi>{item.name}</bdi></dt>
          <dd className={item.state === 'value' ? 'text-ink' : 'text-muted'}>
            {item.state === 'value' ? <bdi>{item.value}</bdi> : t('metadata.' + item.state)}
          </dd>
        </div>)}
      </dl>}
    </section>
  );
}

type EditorProps = {
  value: PageWrite;
  update: (patch: Partial<PageWrite>) => void;
  busy: boolean;
  expired: () => void;
};

const field = 'min-w-0 rounded-lg border border-line bg-paper px-3 py-2 text-ink';
const states = ['value', 'unset', 'unverified', 'not_applicable'] as const;

export function MetadataEditor({ value, update, busy, expired }: EditorProps) {
  const { t } = useLanguage();
  const [choosing, setChoosing] = useState(false);
  const [tagInput, setTagInput] = useState<string>();
  const [problem, setProblem] = useState(false);
  const { tags = [], properties = [], template } = value;
  const invalidTags = tags.length > limits.tags || tags.some(tag => tag.length > limits.tag)
    || new Set(tags).size !== tags.length;
  const names = new Set(properties.map(item => item.name.trim()));

  function setProperties(items: Property[]) {
    setProblem(false);
    update({ properties: items });
  }

  function setProperty(index: number, item: Property) {
    setProperties(properties.map((entry, i) => i === index ? item : entry));
  }

  function apply(item: Template) {
    setChoosing(false);
    const additions = item.fields.filter(name => !names.has(name)).map(name => ({ name, state: 'unset' as const }));
    if (properties.length + additions.length > limits.fields) {
      setProblem(true);
      return;
    }
    setProblem(false);
    update({
      template: { id: item.id, version: item.version }, properties: [...properties, ...additions],
      ...(value.markdown === '' && { markdown: item.markdown }),
    });
  }

  return <details className="mb-5 rounded-xl border border-line text-sm">
    <summary className="cursor-pointer px-4 py-3 font-medium text-ink">{t('metadata.title')}</summary>
    <fieldset disabled={busy} className="min-w-0 space-y-4 px-4 pb-4">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="flex items-center gap-1.5 text-accent hover:underline" onClick={() => setChoosing(true)}>
          <FileStack size={15} />{t('metadata.choose')}
        </button>
        {template && <TemplateSource template={template} />}
      </div>
      {problem && <p role="alert" className="text-warning">{t('metadata.tooMany', { max: limits.fields })}</p>}
      <label className="block">{t('metadata.tags')}
        <textarea aria-label={t('metadata.tags')} rows={2} className={field + ' mt-1.5 block w-full resize-y'}
          placeholder={t('metadata.lines')} value={tagInput ?? tags.join('\n')} onBlur={() => setTagInput(undefined)}
          onChange={event => {
            const raw = event.target.value;
            setTagInput(raw);
            update({ tags: raw.split('\n').map(tag => tag.trim()).filter(Boolean) });
          }} />
      </label>
      {invalidTags && <p role="alert" className="text-warning">
        {t('metadata.invalidTags', { max: limits.tags, length: limits.tag })}
      </p>}
      {properties.map((item, i) => {
        const number = i + 1;
        return <div key={i} className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1.5fr)_auto]">
          <input className={field} aria-label={t('metadata.name', { number })} placeholder={t('metadata.placeholder')}
            required maxLength={limits.name} value={item.name}
            onChange={event => setProperty(i, { ...item, name: event.target.value })} />
          <select className={field} aria-label={t('metadata.state', { number })} value={item.state} onChange={event => {
            const state = states.find(s => s === event.target.value);
            if (state) setProperty(i, state === 'value' ? { name: item.name, state, value: '' } : { name: item.name, state });
          }}>
            {states.map(state => <option key={state} value={state}>{t('metadata.' + state)}</option>)}
          </select>
          {item.state === 'value' && <input className={field} aria-label={t('metadata.text', { number })}
            placeholder={t('metadata.value')} required maxLength={limits.value} value={item.value}
            onChange={event => setProperty(i, { ...item, value: event.target.value })} />}
          <button type="button" className="col-start-2 justify-self-end rounded-md p-2 text-muted hover:bg-sidebar hover:text-warning sm:col-start-4"
            aria-label={t('metadata.remove', { number })} onClick={() => setProperties(properties.filter((_, j) => j !== i))}>
            <X size={16} />
          </button>
        </div>;
      })}
      {names.size !== properties.length && <p role="alert" className="text-warning">{t('metadata.duplicate')}</p>}
      <button type="button" disabled={properties.length >= limits.fields}
        className="flex items-center gap-1.5 text-accent hover:underline disabled:opacity-50"
        onClick={() => setProperties([...properties, { name: '', state: 'unset' }])}>
        <Plus size={15} />{t('metadata.add')}
      </button>
    </fieldset>
    {choosing && <Templates expired={expired} onClose={() => setChoosing(false)} onApply={apply} />}
  </details>;
}
