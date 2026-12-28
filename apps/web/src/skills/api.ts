import type { SkillChange, SkillDetail, SkillEntry, SkillList } from '@prism/contracts';
import { apiFetch, matchesRevision, requireSuccess } from '@/lib/request';

export type Agent = { id: string; name: string };
export class SkillError extends Error {
  constructor(readonly reason: string) { super(reason); }
}

async function request(path: string, signal: AbortSignal, change?: SkillChange) {
  const response = await apiFetch('/skills' + path, { signal, body: change, method: path ? 'PATCH' : 'POST' });
  await requireSuccess(response, SkillError);
  return response;
}

const path = (id: string) => '/' + encodeURIComponent(id);

export async function listSkills(after: string | null, signal: AbortSignal): Promise<SkillList> {
  return (await request(after ? '?after=' + encodeURIComponent(after) : '', signal)).json();
}

export async function readSkill(id: string, version: number | undefined, signal: AbortSignal): Promise<SkillDetail> {
  const result: SkillDetail = await (await request(path(id) + (version ? '?version=' + version : ''), signal)).json();
  // A manually entered hash can also match the reserved connection directory path.
  if (result.entry?.id !== id || !result.versions?.length || (version && result.entry.version !== version)) {
    throw new SkillError('missing');
  }
  return result;
}

export async function skillAgents(signal: AbortSignal): Promise<Agent[]> {
  return (await (await request('/agents', signal)).json()).items;
}

export async function saveSkill(id: string | undefined, input: SkillChange, signal: AbortSignal): Promise<SkillEntry> {
  const saved: SkillEntry = await (await request(id ? path(id) : '', signal, input)).json();
  if (!matchesRevision(saved, id, input.baseVersion + 1) || saved.action !== input.action) throw new SkillError('unavailable');
  return saved;
}

export async function downloadSkill(id: string, release: number, signal: AbortSignal) {
  const response = await request(path(id) + '/export?release=' + release, signal);
  if (!/^attachment;\s*filename="?SKILL\.md"?$/i.test(response.headers.get('Content-Disposition') ?? '')) {
    throw new SkillError('export');
  }
  const file = await response.blob();
  signal.throwIfAborted();
  if (!file.size) throw new SkillError('export');
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'SKILL.md';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
