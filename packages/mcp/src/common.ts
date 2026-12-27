import { createHash } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { AgentError, PageError, SkillChanged } from '@prism/core';
import { z } from 'zod';

export type ReadingLinks = {
  document: (id: string, version: number, anchor?: string) => { url: string; referencePath: string };
  snapshot: (id: string, version: number) => { snapshotUrl: string; snapshotPath: string };
};

export const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const paging = { cursor: id.optional(), limit: z.number().int().min(1).max(50).optional() };
export const readOnly = { readOnlyHint: true, openWorldHint: false };
export const viewId = (text: string) => createHash('sha256').update(text).digest('base64url').slice(0, 22);
function result(data: Record<string, unknown>, failed = false): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data, isError: failed };
}

export function call(work: () => Record<string, unknown>): CallToolResult {
  try {
    return result(work());
  } catch (error) {
    return failure(error);
  }
}

export async function asyncCall(work: () => Promise<Record<string, unknown>>): Promise<CallToolResult> {
  try {
    return result(await work());
  } catch (error) {
    return failure(error);
  }
}

function failure(error: unknown): CallToolResult {
  if (error instanceof SkillChanged) return result({ code: 'skill_changed', currentVersion: error.currentVersion }, true);
  if (error instanceof PageError) {
    if (error.reason === 'too_large' || error.reason === 'limited' || error.reason === 'attachment_unavailable'
        || error.reason === 'stale_preview' || error.reason === 'anchor_missing' || error.reason === 'cursor_changed') return result({ code: error.reason }, true);
    if (error.reason === 'missing') return result({ code: 'unavailable' }, true);
    if (error.reason === 'request_reused') return result({ code: 'request_conflict' }, true);
    if (error.reason === 'conflict') return result({
      code: 'revision_conflict', documentId: error.latest?.id, currentRevision: error.latest?.version,
    }, true);
    return result({ code: 'invalid_input' }, true);
  }
  if (error instanceof AgentError) return result({ code: error.reason }, true);
  return result({ code: 'service_unavailable' }, true);
}
