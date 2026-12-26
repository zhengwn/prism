import { createHash, randomUUID } from 'node:crypto';
import {
  metadataLimits as limits, type PageMetadata, type Property, type Template,
  type TemplateList, type TemplateSummary,
} from '@prism/contracts';
import { AgentError, type AgentSession } from './agents.js';
import { identifier, PageError } from './page-input.js';
import { Visibility } from './tree.js';
import type { DocumentStore } from './documents.js';

export interface TemplateStore {
  list(library: string, agent: string | null, after: string | null, limit: number): TemplateSummary[];
  get(library: string, agent: string | null, id: string, version?: number): Template | undefined;
  agents(library: string): { id: string; name: string }[];
  save(library: string, template: Template): void;
  metadata(library: string, id: string, version: number, value: PageMetadata): void;
}

type Actor = string | AgentSession;

function object(input: unknown, allowed: string[]) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !allowed.includes(key))) throw new PageError('invalid');
  return input as Record<string, unknown>;
}

function text(value: unknown, limit: number, required = true) {
  if (typeof value !== 'string' || (required && !value.trim()) || value.length > limit
      || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) throw new PageError('invalid');
  return value.trim();
}

function distinct(values: string[]) {
  if (new Set(values).size !== values.length) throw new PageError('invalid');
  return values;
}

function names(values: unknown, count: number, length: number) {
  if (!Array.isArray(values) || values.length > count) throw new PageError('invalid');
  return distinct(values.map(value => text(value, length)));
}

function property(input: unknown): Property {
  const { name: key, state, value } = object(input, ['name', 'state', 'value']);
  const name = text(key, limits.name);
  if (state === 'value') return { name, state, value: text(value, limits.value) };
  if (value !== undefined || (state !== 'unset' && state !== 'unverified' && state !== 'not_applicable')) {
    throw new PageError('invalid');
  }
  return { name, state };
}

export function metadataInput({ tags, properties, template }: Record<string, unknown>) {
  const data: PageMetadata = {};
  if (tags !== undefined) data.tags = names(tags, limits.tags, limits.tag);
  if (properties !== undefined) {
    if (!Array.isArray(properties) || properties.length > limits.fields) throw new PageError('invalid');
    data.properties = properties.map(property);
    distinct(data.properties.map(item => item.name));
  }
  if (template !== undefined) {
    const { id, version } = object(template, ['id', 'version']);
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw new PageError('invalid');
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
  constructor(private readonly store: DocumentStore) {}

  private scope(actor: Actor) {
    const identity = typeof actor === 'string' ? { owner: actor } : actor.authorize();
    const library = this.store.library(identity.owner);
    if (!library) throw new PageError('missing');
    if (!('id' in identity)) return { library, agent: null };
    return { library, agent: identity.id, visibility: new Visibility(this.store.tree.topology(library, identity.id), identity.access) };
  }

  connections(actor: Actor) {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    return { items: this.store.templates.agents(this.scope(actor).library) };
  }

  list(actor: Actor, query: Record<string, unknown> = {}): TemplateList {
    const { limit = '30', after } = object(query, ['limit', 'after']);
    if (typeof limit !== 'string' || !/^([1-9]\d?|100)$/.test(limit)) throw new PageError('invalid');
    const { library, agent, visibility } = this.scope(actor);
    const cursor = after === undefined ? null : identifier(after);
    if (cursor && !this.store.templates.get(library, agent, cursor)) throw new PageError('missing');
    const items = this.store.templates.list(library, agent, cursor, Number(limit) + 1);
    const more = items.length > Number(limit);
    if (more) items.pop();
    return {
      items: visibility ? items.map(item => ({
        ...item, name: visibility.text(item.name), description: visibility.text(item.description),
      })) : items,
      next: more ? items.at(-1)!.id : null,
    };
  }

  get(actor: Actor, id: string, version?: number): Template {
    if (version !== undefined && (!Number.isSafeInteger(version) || version < 1)) throw new PageError('invalid');
    const { library, agent, visibility } = this.scope(actor);
    const value = this.store.templates.get(library, agent, identifier(id), version);
    if (!value) throw new PageError('missing');
    return visibility ? {
      ...value, name: visibility.text(value.name), description: visibility.text(value.description),
      markdown: visibility.text(value.markdown), fields: value.fields.map(name => visibility.text(name)),
    } : value;
  }

  write(actor: Actor, id: string | null, body: unknown): Template {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    if (id !== null) identifier(id);
    const raw = object(body, ['requestId', 'baseVersion', 'name', 'description', 'markdown', 'fields', 'agentIds']);
    const request = identifier(raw.requestId);
    const { baseVersion, markdown, agentIds = [] } = raw;
    if (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion)
        || (id === null ? baseVersion !== 0 : baseVersion < 1)
        || typeof markdown !== 'string' || /[\0\p{Cs}]/u.test(markdown)
        || Buffer.byteLength(markdown) > limits.templateBytes || !Array.isArray(agentIds)) throw new PageError('invalid');
    const content = {
      name: text(raw.name, limits.name), description: text(raw.description ?? '', limits.description, false),
      markdown, fields: names(raw.fields ?? [], limits.fields, limits.name), agentIds: distinct(agentIds.map(identifier)).sort(),
    };
    const fingerprint = createHash('sha256').update(JSON.stringify(['template', id, baseVersion, content])).digest('hex');
    return this.store.transaction(() => {
      const { library } = this.scope(actor);
      const prior = this.store.tree.replay(library, request);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new PageError('request_reused');
        const source: { id: string; version: number } = JSON.parse(prior.result);
        return this.get(actor, source.id, source.version);
      }
      if (this.store.replay(library, request)) throw new PageError('request_reused');
      if (id !== null) {
        const current = this.get(actor, id);
        if (current.version !== baseVersion) throw new TemplateConflict(current);
      }
      const active = new Set(this.store.templates.agents(library).map(connection => connection.id));
      if (content.agentIds.some(key => !active.has(key))) throw new PageError('missing');
      const value = { id: id ?? randomUUID(), version: baseVersion + 1, updatedAt: Date.now(), ...content };
      this.store.templates.save(library, value);
      this.store.tree.record(library, request, fingerprint, JSON.stringify({ id: value.id, version: value.version }));
      return value;
    });
  }
}

export class TemplateConflict extends Error {
  constructor(readonly latest: Template) { super('conflict'); }
}
