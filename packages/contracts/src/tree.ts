import type { AgentAccess } from './agents.js';

export type DocumentRef = { id: string; title: string };
export const pageSettings = ['inherit', 'none', 'read', 'write'] as const;
export type PageSetting = typeof pageSettings[number];
export type EffectiveAccess = 'none' | AgentAccess;

type TreeBase = { treeVersion: number; baseVersion: number };
export type PagePermissions = TreeBase & {
  sourceVersion?: number;
  items: {
    agentId: string;
    name: string;
    access: AgentAccess;
    suggestOnly?: true;
    setting: PageSetting;
    effective: EffectiveAccess;
    inheritedAccess: EffectiveAccess;
    inheritedFrom: DocumentRef | null;
    following: number;
    exceptions: number;
    exceptionRoots: DocumentRef[];
    retainedSources?: (DocumentRef & { access: AgentAccess })[];
  }[];
};
export type PermissionChange = TreeBase & { requestId: string; agentId: string; setting: PageSetting; sourceVersion?: number; syncSourceIds?: string[] };
export type MovePreview = TreeBase & {
  previewToken: string;
  document: DocumentRef;
  from: DocumentRef | null;
  to: DocumentRef | null;
  subtreeSize: number;
  attachments: number;
  sources: number;
  expands: boolean;
  changes: {
    document: DocumentRef;
    agentId: string;
    agentName: string;
    suggestOnly?: true;
    before: EffectiveAccess;
    after: EffectiveAccess;
    setting: PageSetting;
    attachments: { id: string; name: string }[];
    sources: (DocumentRef & { linked: boolean; cited: boolean; access: EffectiveAccess })[];
  }[];
};
export type MoveRequest = TreeBase & {
  requestId: string;
  parentId: string | null;
  previewToken: string;
  acceptExpansion: boolean;
};
export type TreeResult = TreeBase & { documentId: string; parentId: string | null };

export type TrashEntry = DocumentRef & {
  parentId: string | null; version: number; deletedAt: number; count: number;
};
export type TrashPreview = DocumentRef & TreeBase & {
  operation: 'trash' | 'restore';
  documentIds: string[];
  count: number;
  sourceVersion: number;
  previewToken: string;
  connections: { agentId: string; name: string; count: number }[];
  sources: number;
  attachments: number;
};
export type TrashRequest = Pick<TrashPreview, 'operation' | 'treeVersion' | 'baseVersion' | 'sourceVersion' | 'previewToken'> & {
  requestId: string;
};
