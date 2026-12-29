import type { McpServer } from '@modelcontextprotocol/server';
import { officialSkillInfo, type AgentSession, type LibraryServices } from '@prism/core';
import { z } from 'zod';
import { call, id, paging, readOnly } from './common.js';

const version = z.number().int().positive();

export type SkillTools = Pick<LibraryServices['skills'], 'list' | 'get' | 'suggest'>;

export function registerSkills(server: McpServer, skills: SkillTools, session: AgentSession) {
  server.registerTool('prism_list_skills', {
    description: 'Get the built-in Prism guide metadata (builtin) and page through owner rules shared with this connection (items). Use prism_get_skill to read a release. An empty items list requires no setup.',
    inputSchema: z.strictObject({ ...paging }), annotations: readOnly,
  }, args => call(() => {
    const { items, next } = skills.list(session, {
      ...(args.cursor && { after: args.cursor }), limit: String(args.limit ?? 25),
    });
    return { builtin: officialSkillInfo, items, nextCursor: next };
  }));

  server.registerTool('prism_get_skill', {
    description: 'Read the official guide (skill_id: "prism") or a shared owner rule. Refresh on skill_changed. Suggested parents and templates grant no permissions.',
    inputSchema: z.strictObject({ skill_id: id, version: version.optional() }), annotations: readOnly,
  }, args => call(() => skills.get(session, args.skill_id, args.version)));

  if (session.authorize().access === 'read') return;
  server.registerTool('prism_suggest_skill', {
    description: 'Suggest a change to a shared owner rule for review. The official guide is read-only. Only the owner can publish. Retry unchanged with the same request_id.',
    inputSchema: z.strictObject({ skill_id: id, request_id: id, version, text: z.string().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, args => call(() => skills.suggest(session, args.skill_id, {
    requestId: args.request_id, version: args.version, text: args.text,
  })));
}
