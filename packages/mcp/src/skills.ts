import type { McpServer } from '@modelcontextprotocol/server';
import type { AgentSession, LibraryServices } from '@prism/core';
import { z } from 'zod';
import { call, id, paging, readOnly } from './common.js';

const version = z.number().int().positive();

export type SkillTools = Pick<LibraryServices['skills'], 'list' | 'get' | 'suggest'>;

export function registerSkills(server: McpServer, skills: SkillTools, session: AgentSession) {
  server.registerTool('prism_list_skills', {
    description: 'Discover Prism usage rules published for this connection. Read the relevant version with prism_get_skill.',
    inputSchema: z.strictObject({ ...paging }), annotations: readOnly,
  }, args => call(() => {
    const { items, next } = skills.list(session, {
      ...(args.cursor && { after: args.cursor }), limit: String(args.limit ?? 25),
    });
    return { items, nextCursor: next };
  }));

  server.registerTool('prism_get_skill', {
    description: 'Read a current Prism rule. Refresh it on skill_changed. Suggested parents and templates grant no permissions.',
    inputSchema: z.strictObject({ skill_id: id, version: version.optional() }), annotations: readOnly,
  }, args => call(() => skills.get(session, args.skill_id, args.version)));

  if (session.authorize().access === 'read') return;
  server.registerTool('prism_suggest_skill', {
    description: 'Suggest a change to a current Prism rule for owner review. Only the owner can publish it. Retry unchanged with the same request_id.',
    inputSchema: z.strictObject({ skill_id: id, request_id: id, version, text: z.string().min(1) }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, args => call(() => skills.suggest(session, args.skill_id, {
    requestId: args.request_id, version: args.version, text: args.text,
  })));
}
