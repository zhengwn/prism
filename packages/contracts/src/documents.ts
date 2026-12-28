import type { Citation, CitationRemoval, Attachment } from './sources.js';
import type { AgentAccess } from './agents.js';
import type { DocumentRef } from './tree.js';

import type { PageMetadata } from './templates.js';

export type PageSummary = {
  id: string;
  parentId: string | null;
  title: string;
  version: number;
  createdAt: number;
  updatedAt: number;
};
export type LibraryPage = PageSummary & PageMetadata & { confirmedAt?: number; attachments?: Attachment[]; citations?: Citation[]; citationView?: string; markdown: string; authorId: string; agentName?: string };
export type PageWithAncestors = { page: LibraryPage; ancestors: DocumentRef[] };
export type RevisionSummary = Pick<LibraryPage, 'version' | 'title' | 'authorId' | 'agentName' | 'updatedAt'> & {
  confirmedAt?: number;
  restoredFrom?: number;
  restoreReason?: string;
};
export type HistoricalPage = LibraryPage & RevisionSummary & { currentVersion: number; readingOrigin?: string };
export type RevisionList = { items: RevisionSummary[]; next: number | null; currentVersion: number };
export type RestoreRevision = { requestId: string; baseVersion: number; sourceVersion: number; reason?: string };
export const restoreReasonLimit = 500;
export type Children = {
  items: (PageSummary & { hasChildren: boolean; access?: AgentAccess })[];
  next: string | null;
};
export type PageWrite = PageMetadata & {
  uploadIds?: string[];
  removeAttachmentIds?: string[];
  citation?: Citation;
  removeCitation?: CitationRemoval;
  requestId: string;
  baseVersion: number;
  title: string;
  markdown: string;
  parentId?: string | null;
};
export const titleLimit = 200;
export const markdownBytes = 512 * 1024;
