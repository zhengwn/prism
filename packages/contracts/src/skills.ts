// Owner-created rules use UUIDs. This stable ID identifies the bundled release.
export const officialSkill = { skillId: 'prism', version: 1 } as const;

export type SkillContent = {
  name: string;
  description: string;
  body: string;
  parentId?: string;
  templateId?: string;
};

export type SkillAction = 'draft' | 'publish' | 'rollback' | 'disable';
export type SkillSummary = {
  id: string;
  name: string;
  description: string;
  version: number;
  action: SkillAction;
  updatedAt: number;
  release: number;
  publishedVersion: number | null;
  rollbackFrom?: number;
};
export type SkillEntry = SkillSummary & SkillContent & { agentIds: string[] };
export type SkillSuggestion = { id: string; agentId: string; agentName: string; release: number; text: string; createdAt: number };
export type SkillDetail = {
  entry: SkillEntry;
  versions: SkillSummary[];
  suggestions: SkillSuggestion[];
};
export type SkillList = { items: SkillSummary[]; next: string | null };
export type SkillChange = { requestId: string; baseVersion: number } & (
  | ({ action: 'draft' } & SkillContent)
  | ({ action: 'publish'; agentIds: string[] } & SkillContent)
  | { action: 'rollback'; sourceVersion: number; agentIds: string[] }
  | { action: 'disable' }
);
export const skillLimits = { name: 80, description: 320, bodyBytes: 64 * 1024, suggestion: 2000 } as const;
