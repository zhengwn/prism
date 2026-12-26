import { createHash, randomUUID } from 'node:crypto';
import {
  filterDocumentTargets, skillLimits, type SkillContent, type SkillDetail, type SkillEntry, type SkillList, type SkillSummary, type SkillSuggestion,
} from '@prism/contracts';
import { AgentError, type AgentSession } from './agents.js';
import type { DocumentStore } from './documents.js';
import { identifier, PageError } from './page-input.js';
import { Visibility } from './tree.js';

export interface SkillStore {
  list(library: string, agent: string | null, after: string | null, limit: number): SkillSummary[];
  get(library: string, id: string, version?: number): SkillEntry | undefined;
  published(library: string, id: string, agent: string | null): SkillEntry | undefined;
  versions(library: string, id: string): SkillSummary[];
  save(library: string, entry: SkillEntry): void;
  suggestions(library: string, id: string): SkillSuggestion[];
  suggest(library: string, id: string, release: number, agent: string, suggestion: { id: string; text: string; createdAt: number }): void;
}

type Actor = string | AgentSession;
type Directory = { items: { skillId: string; name: string; description: string; version: number }[]; next: string | null };
export class SkillChanged extends Error {
  constructor(readonly currentVersion: number) { super('skill_changed'); }
}

function object(value: unknown, fields: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !fields.includes(key))) throw new PageError('invalid');
  return value as Record<string, unknown>;
}

function positive(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new PageError('invalid');
  return value;
}

function line(value: unknown, limit: number) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit
      || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) throw new PageError('invalid');
  return value.trim();
}

function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || /\p{Cs}/u.test(value)
      || Buffer.byteLength(value) > skillLimits.bodyBytes) throw new PageError('invalid');
  return value;
}

function content(value: Record<string, unknown>): SkillContent {
  return {
    name: line(value.name, skillLimits.name), description: line(value.description, skillLimits.description), body: text(value.body),
    ...(value.parentId !== undefined && { parentId: identifier(value.parentId) }),
    ...(value.templateId !== undefined && { templateId: identifier(value.templateId) }),
  };
}

function change(id: string | null, body: unknown) {
  const keys = ['action', 'requestId', 'baseVersion'];
  const fields = ['name', 'description', 'body', 'parentId', 'templateId'];
  const { action, requestId, baseVersion } = object(body, [...keys, ...fields, 'agentIds', 'sourceVersion']);
  if (action !== 'draft' && action !== 'publish' && action !== 'rollback' && action !== 'disable') throw new PageError('invalid');
  const publishing = action === 'publish' || action === 'rollback';
  const editing = action === 'publish' || action === 'draft';
  if (id === null && (!editing || baseVersion !== 0)) throw new PageError('invalid');
  const data = object(body, [...keys, ...(editing ? fields : []), ...(publishing ? ['agentIds'] : []),
    ...(action === 'rollback' ? ['sourceVersion'] : [])]);
  const agents = publishing ? data.agentIds : [];
  if (!Array.isArray(agents) || (publishing && !agents.length) || new Set(agents).size !== agents.length) {
    throw new PageError('invalid');
  }
  return { action, publishing, requestId: identifier(requestId), baseVersion: id === null ? 0 : positive(baseVersion),
    input: editing ? content(data) : undefined, from: action === 'rollback' ? positive(data.sourceVersion) : undefined,
    agentIds: agents.map(identifier).sort() } as const;
}

export class Skills {
  constructor(private readonly store: DocumentStore) {}

  private scope(actor: Actor) {
    const grant = typeof actor === 'string' ? undefined : actor.authorize();
    const library = this.store.library(typeof actor === 'string' ? actor : grant!.owner);
    if (!library) throw new PageError('missing');
    return { library, grant, visible: grant && new Visibility(this.store.tree.topology(library, grant.id), grant.access) };
  }

  private owner(actor: Actor) {
    if (typeof actor !== 'string') throw new AgentError('forbidden');
    return this.scope(actor).library;
  }

  private record(library: string, id: string, version?: number) {
    const entry = this.store.skills.get(library, identifier(id), version);
    if (!entry) throw new PageError('missing');
    return entry;
  }

  connections(actor: Actor) { return { items: this.store.templates.agents(this.owner(actor)) }; }

  list(actor: string, query?: Record<string, unknown>): SkillList;
  list(actor: AgentSession, query?: Record<string, unknown>): Directory;
  list(actor: Actor, query: Record<string, unknown> = {}): SkillList | Directory {
    const { after, limit = '30' } = object(query, ['after', 'limit']);
    if (typeof limit !== 'string' || !/^([1-9]\d?|100)$/.test(limit)) throw new PageError('invalid');
    const { library, grant, visible } = this.scope(actor);
    const cursor = after === undefined ? null : identifier(after);
    if (cursor && !(grant ? this.store.skills.published(library, cursor, grant.id) : this.store.skills.get(library, cursor))) {
      throw new PageError('missing');
    }
    const items = this.store.skills.list(library, grant?.id ?? null, cursor, Number(limit) + 1);
    const more = items.length > Number(limit);
    if (more) items.pop();
    const next = more ? items.at(-1)!.id : null;
    if (!visible) return { items, next };
    return { items: items.map(item => ({ skillId: item.id, name: visible.text(item.name),
      description: visible.text(item.description), version: item.release })), next };
  }

  detail(actor: Actor, id: string, version?: number): SkillDetail {
    const library = this.owner(actor);
    const entry = this.record(library, id, version === undefined ? undefined : positive(version));
    return { entry, versions: this.store.skills.versions(library, id), suggestions: this.store.skills.suggestions(library, id) };
  }

  // Check publication and audience first. A stale version response must not identify a private rule.
  get(actor: AgentSession, id: string, version?: number) {
    const { library, grant, visible } = this.scope(actor);
    if (!grant || !visible) throw new AgentError('forbidden');
    const item = this.store.skills.published(library, identifier(id), grant.id);
    if (!item) throw new PageError('missing');
    if (version !== undefined && item.release !== positive(version)) throw new SkillChanged(item.release);
    const { parentId, templateId } = item;
    return {
      skillId: id, version: item.release, name: visible.text(item.name), description: visible.text(item.description),
      body: visible.text(item.body),
      ...(parentId && visible.parent(parentId) && { parentId }),
      ...(templateId && this.store.templates.get(library, grant.id, templateId) && { templateId }),
    };
  }

  private once(library: string, key: string, params: unknown[], save: () => { id: string; version: number }) {
    const fingerprint = createHash('sha256').update(JSON.stringify(params)).digest('hex');
    const previous = this.store.tree.replay(library, key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new PageError('request_reused');
      return JSON.parse(previous.result) as { id: string; version: number };
    }
    if (this.store.replay(library, key)) throw new PageError('request_reused');
    const receipt = save();
    this.store.tree.record(library, key, fingerprint, JSON.stringify(receipt));
    return receipt;
  }

  write(actor: Actor, id: string | null, body: unknown) {
    const library = this.owner(actor);
    const input = change(id, body);
    const { action, baseVersion, requestId, from, agentIds, publishing } = input;
    return this.store.transaction(() => {
      const receipt = this.once(library, requestId, ['skill', id, input], () => {
        const current = id === null ? undefined : this.record(library, id);
        if (baseVersion !== (current?.version ?? 0)) throw new PageError('conflict');
        if (action === 'disable' && !current?.publishedVersion) throw new PageError('invalid');
        const prior = from && this.record(library, id!, from);
        if (prior && prior.action !== 'publish' && prior.action !== 'rollback') throw new PageError('invalid');
        const rule = input.input ?? content(prior || current!);
        if (action !== 'disable') {
          if (rule.parentId && !this.store.read(library, rule.parentId)) throw new PageError('missing');
          if (rule.templateId && !this.store.templates.get(library, null, rule.templateId)) throw new PageError('missing');
        }
        if (publishing) {
          const active = new Set(this.store.templates.agents(library).map(entry => entry.id));
          if (agentIds.some(agent => !active.has(agent))) throw new PageError('missing');
        }
        const version = baseVersion + 1;
        const entry: SkillEntry = {
          ...rule, id: id ?? randomUUID(), action, version, updatedAt: Date.now(),
          release: (current?.release ?? 0) + Number(publishing),
          publishedVersion: publishing ? version : action === 'disable' ? null : current?.publishedVersion ?? null,
          ...(from && { rollbackFrom: from }), agentIds,
        };
        this.store.skills.save(library, entry);
        return { id: entry.id, version };
      });
      return this.record(library, receipt.id, receipt.version);
    });
  }

  suggest(actor: AgentSession, id: string, body: unknown) {
    const input = object(body, ['requestId', 'version', 'text']);
    const request = identifier(input.requestId);
    const version = positive(input.version);
    const suggestion = text(input.text);
    if (suggestion.length > skillLimits.suggestion) throw new PageError('invalid');
    return this.store.transaction(() => {
      const { library, grant } = this.scope(actor);
      if (!grant || grant.access === 'read') throw new AgentError('forbidden');
      this.get(actor, id, version);
      const receipt = this.once(library, 'agent:' + grant.id + ':' + request, ['skill-suggestion', id, version, suggestion], () => {
        const item = { id: randomUUID(), text: suggestion, createdAt: Date.now() };
        this.store.skills.suggest(library, id, version, grant.id, item);
        return { id: item.id, version };
      });
      return { id: receipt.id };
    });
  }

  export(actor: Actor, id: string, release: number) {
    const library = this.owner(actor);
    const entry = this.store.skills.published(library, identifier(id), null);
    if (!entry) throw new PageError('missing');
    if (positive(release) !== entry.release) throw new SkillChanged(entry.release);
    // Static copies have no live viewer. Omit structured private targets and strip internal routes.
    const name = 'prism-' + id;
    return ['---', 'name: ' + name, 'description: ' + JSON.stringify(filterDocumentTargets(entry.description)), '---', '',
      '# ' + filterDocumentTargets(entry.name), '', 'Prism · ' + id + ' · v' + entry.release, '',
      filterDocumentTargets(entry.body), ''].join('\n');
  }
}
