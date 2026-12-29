import { randomUUID } from 'node:crypto';
import {
  filterDocumentTargets, skillLimits, type SkillContent, type SkillDetail, type SkillEntry, type SkillList, type SkillSummary, type SkillSuggestion,
} from '@prism/contracts';
import { AgentError, type AgentSession } from './agents.js';
import type { PageStore } from './page-store.js';
import { baseRevision, bodyText, fields, identifier, identifiers, PageError, pageLimit, positive, singleLine } from './page-input.js';
import { once, requestKey, type WriteStore } from './requests.js';
import { accessScope, ownerLibrary, type Actor } from './access.js';
import { officialSkillBody, officialSkillFile, officialSkillInfo } from './official-skill.js';
import type { TemplateStore } from './templates.js';
import type { VisibilityStore } from './visibility.js';

export interface SkillStore {
  list(library: string, agent: string | null, after: string | null, limit: number): SkillSummary[];
  get(library: string, id: string, version?: number): SkillEntry | undefined;
  published(library: string, id: string, agent: string | null): SkillEntry | undefined;
  versions(library: string, id: string): SkillSummary[];
  save(library: string, entry: SkillEntry): void;
  suggestions(library: string, id: string): SkillSuggestion[];
  suggest(library: string, id: string, release: number, agent: string, suggestion: { id: string; text: string; createdAt: number }): void;
}

type Directory = { items: { skillId: string; name: string; description: string; version: number }[]; next: string | null };
export class SkillChanged extends Error {
  constructor(readonly currentVersion: number) { super('skill_changed'); }
}

function text(value: unknown) {
  const body = bodyText(value, skillLimits.bodyBytes);
  if (!body.trim()) throw new PageError('invalid');
  return body;
}

function content(value: Record<string, unknown>): SkillContent {
  return {
    name: singleLine(value.name, skillLimits.name), description: singleLine(value.description, skillLimits.description), body: text(value.body),
    ...(value.parentId !== undefined && { parentId: identifier(value.parentId) }),
    ...(value.templateId !== undefined && { templateId: identifier(value.templateId) }),
  };
}

function change(id: string | null, body: unknown) {
  const keys = ['action', 'requestId', 'baseVersion'];
  const contentFields = ['name', 'description', 'body', 'parentId', 'templateId'];
  const { action, requestId, baseVersion } = fields(body, [...keys, ...contentFields, 'agentIds', 'sourceVersion']);
  if (action !== 'draft' && action !== 'publish' && action !== 'rollback' && action !== 'disable') throw new PageError('invalid');
  const publishing = action === 'publish' || action === 'rollback';
  const editing = action === 'publish' || action === 'draft';
  if (id === null && !editing) throw new PageError('invalid');
  const data = fields(body, [...keys, ...(editing ? contentFields : []), ...(publishing ? ['agentIds'] : []),
    ...(action === 'rollback' ? ['sourceVersion'] : [])]);
  const agents = publishing ? identifiers(data.agentIds) : [];
  if (publishing && !agents.length) throw new PageError('invalid');
  return { action, publishing, requestId: identifier(requestId), baseVersion: baseRevision(baseVersion, id === null),
    input: editing ? content(data) : undefined, from: action === 'rollback' ? positive(data.sourceVersion) : undefined,
    agentIds: agents.sort() } as const;
}

export class Skills {
  constructor(private readonly store: WriteStore & VisibilityStore & Pick<PageStore, 'snapshot' | 'read'> & {
    skills: SkillStore;
    templates: Pick<TemplateStore, 'agents' | 'get'>;
  }) {}

  private record(library: string, id: string, version?: number) {
    const entry = this.store.skills.get(library, identifier(id), version);
    if (!entry) throw new PageError('missing');
    return entry;
  }

  connections(actor: Actor) { return { items: this.store.templates.agents(ownerLibrary(this.store, actor)) }; }

  list(actor: string, query?: Record<string, unknown>): SkillList;
  list(actor: AgentSession, query?: Record<string, unknown>): Directory;
  list(actor: Actor, query: Record<string, unknown> = {}): SkillList | Directory {
    return this.store.snapshot(() => {
      const { after, limit } = fields(query, ['after', 'limit']);
      const count = pageLimit(limit);
      const { library, grant, visibility: visible } = accessScope(this.store, actor);
      const cursor = after === undefined ? null : identifier(after);
      if (cursor && !(grant ? this.store.skills.published(library, cursor, grant.id) : this.store.skills.get(library, cursor))) {
        throw new PageError('missing');
      }
      const items = this.store.skills.list(library, grant?.id ?? null, cursor, count + 1);
      const more = items.length > count;
      if (more) items.pop();
      const next = more ? items.at(-1)!.id : null;
      if (!visible) return { items, next };
      return { items: items.map(item => ({ skillId: item.id, name: visible.text(item.name),
        description: visible.text(item.description), version: item.release })), next };
    });
  }

  detail(actor: Actor, id: string, version?: number): SkillDetail {
    const library = ownerLibrary(this.store, actor);
    const entry = this.record(library, id, version === undefined ? undefined : positive(version));
    return { entry, versions: this.store.skills.versions(library, id), suggestions: this.store.skills.suggestions(library, id) };
  }

  // Check publication and audience first. A stale version response must not identify a private rule.
  get(actor: AgentSession, id: string, version?: number) {
    return this.store.snapshot(() => {
      const { library, grant, visibility: visible } = accessScope(this.store, actor);
      if (!grant || !visible) throw new AgentError('forbidden');
      if (id === officialSkillInfo.skillId) {
        if (version !== undefined && positive(version) !== officialSkillInfo.version) throw new SkillChanged(officialSkillInfo.version);
        return { ...officialSkillInfo, body: officialSkillBody };
      }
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
    });
  }

  write(actor: Actor, id: string | null, body: unknown) {
    const library = ownerLibrary(this.store, actor);
    const input = change(id, body);
    const { action, baseVersion, requestId, from, agentIds, publishing } = input;
    return this.store.transaction(() => {
      const receipt = once(this.store, library, requestId, ['skill', id, input], () => {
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
    const input = fields(body, ['requestId', 'version', 'text']);
    const request = identifier(input.requestId);
    const version = positive(input.version);
    const suggestion = text(input.text);
    if (suggestion.length > skillLimits.suggestion) throw new PageError('invalid');
    return this.store.transaction(() => {
      const { library, grant } = accessScope(this.store, actor);
      if (!grant || grant.access === 'read') throw new AgentError('forbidden');
      if (id === officialSkillInfo.skillId) throw new PageError('missing');
      this.get(actor, id, version);
      const receipt = once(this.store, library, requestKey(request, grant.id), ['skill-suggestion', id, version, suggestion], () => {
        const item = { id: randomUUID(), text: suggestion, createdAt: Date.now() };
        this.store.skills.suggest(library, id, version, grant.id, item);
        return { id: item.id, version };
      });
      return { id: receipt.id };
    });
  }

  export(actor: Actor, id: string, release: number) {
    const library = ownerLibrary(this.store, actor);
    if (id === officialSkillInfo.skillId) {
      if (positive(release) !== officialSkillInfo.version) throw new SkillChanged(officialSkillInfo.version);
      return officialSkillFile;
    }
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
