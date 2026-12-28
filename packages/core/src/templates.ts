import { randomUUID } from 'node:crypto';
import {
  metadataLimits as limits, type PageMetadata, type Property, type Template,
  type TemplateList, type TemplateSummary,
} from '@prism/contracts';
import { accessScope, type Actor } from './access.js';
import { AgentError } from './agents.js';
import { baseRevision, bodyText, fields, identifier, identifiers, listInput, PageError, pageLimit, positive, singleLine } from './page-input.js';
import { once, type WriteStore } from './requests.js';
import type { VisibilityStore } from './visibility.js';
import type { PageStore } from './page-store.js';

export interface TemplateStore {
  list(library: string, agent: string | null, after: string | null, limit: number): TemplateSummary[];
  get(library: string, agent: string | null, id: string, version?: number): Template | undefined;
  agents(library: string): { id: string; name: string }[];
  save(library: string, template: Template): void;
  metadata(library: string, id: string, version: number, value: PageMetadata): void;
}


function distinct(values: string[]) {
  if (new Set(values).size !== values.length) throw new PageError('invalid');
  return values;
}

function names(values: unknown, count: number, length: number) {
  return distinct(listInput(values, value => singleLine(value, length), count));
}

function property(input: unknown): Property {
  const { name: key, state, value } = fields(input, ['name', 'state', 'value']);
  const name = singleLine(key, limits.name);
  if (state === 'value') return { name, state, value: singleLine(value, limits.value) };
  if (value !== undefined || (state !== 'unset' && state !== 'unverified' && state !== 'not_applicable')) {
    throw new PageError('invalid');
  }
  return { name, state };
}

export function metadataInput({ tags, properties, template }: Record<string, unknown>) {
  const data: PageMetadata = {};
  if (tags !== undefined) data.tags = names(tags, limits.tags, limits.tag);
  if (properties !== undefined) {
    data.properties = listInput(properties, property, limits.fields);
    distinct(data.properties.map(item => item.name));
  }
  if (template !== undefined) {
    const { id, version: raw } = fields(template, ['id', 'version']);
    const version = positive(raw);
    data.template = { id: identifier(id), version };
  }
  return data;
}

export function metadataSnapshot(data: PageMetadata): PageMetadata {
  return {
    ...(data.tags?.length && { tags: data.tags }),
    ...(data.properties?.length && { properties: data.properties }),
    ...(data.template && { template: data.template }),
  };
}

export class Templates {
  constructor(private readonly store: WriteStore & VisibilityStore & Pick<PageStore, 'snapshot'> & {
    templates: Pick<TemplateStore, 'get' | 'list' | 'agents' | 'save'>;
  }) {}

  private scope(actor: Actor) {
    const { library, grant, visibility } = accessScope(this.store, actor);
    return { library, agent: grant?.id ?? null, visibility };
  }

  connections(actor: Actor) {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    return { items: this.store.templates.agents(this.scope(actor).library) };
  }

  list(actor: Actor, query: Record<string, unknown> = {}): TemplateList {
    return this.store.snapshot(() => {
      const { limit, after } = fields(query, ['limit', 'after']);
      const count = pageLimit(limit);
      const { library, agent, visibility } = this.scope(actor);
      const cursor = after === undefined ? null : identifier(after);
      if (cursor && !this.store.templates.get(library, agent, cursor)) throw new PageError('missing');
      const items = this.store.templates.list(library, agent, cursor, count + 1);
      const more = items.length > count;
      if (more) items.pop();
      return {
        items: visibility ? items.map(item => ({
          ...item, name: visibility.text(item.name), description: visibility.text(item.description),
        })) : items,
        next: more ? items.at(-1)!.id : null,
      };
    });
  }

  get(actor: Actor, id: string, version?: number): Template {
    return this.store.snapshot(() => {
      if (version !== undefined) positive(version);
      const { library, agent, visibility } = this.scope(actor);
      const value = this.store.templates.get(library, agent, identifier(id), version);
      if (!value) throw new PageError('missing');
      return visibility ? {
        ...value, name: visibility.text(value.name), description: visibility.text(value.description),
        markdown: visibility.text(value.markdown), fields: value.fields.map(name => visibility.text(name)),
      } : value;
    });
  }

  write(actor: Actor, id: string | null, body: unknown): Template {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    if (id !== null) identifier(id);
    const raw = fields(body, ['requestId', 'baseVersion', 'name', 'description', 'markdown', 'fields', 'agentIds']);
    const request = identifier(raw.requestId);
    const { agentIds = [] } = raw;
    const baseVersion = baseRevision(raw.baseVersion, id === null);
    const markdown = bodyText(raw.markdown, limits.templateBytes);
    const content = {
      name: singleLine(raw.name, limits.name), description: singleLine(raw.description ?? '', limits.description, false),
      markdown, fields: names(raw.fields ?? [], limits.fields, limits.name), agentIds: identifiers(agentIds).sort(),
    };
    return this.store.transaction(() => {
      const { library } = this.scope(actor);
      const receipt = once(this.store, library, request, ['template', id, baseVersion, content], () => {
        if (id !== null) {
          const current = this.get(actor, id);
          if (current.version !== baseVersion) throw new TemplateConflict(current);
        }
        const active = new Set(this.store.templates.agents(library).map(connection => connection.id));
        if (content.agentIds.some(key => !active.has(key))) throw new PageError('missing');
        const value = { id: id ?? randomUUID(), version: baseVersion + 1, updatedAt: Date.now(), ...content };
        this.store.templates.save(library, value);
        return { id: value.id, version: value.version };
      });
      return this.get(actor, receipt.id, receipt.version);
    });
  }
}

export class TemplateConflict extends Error {
  constructor(readonly latest: Template) { super('conflict'); }
}
