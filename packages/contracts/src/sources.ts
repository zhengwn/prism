import type { AgentAccess } from './agents.js';
import type { DocumentRef, EffectiveAccess } from './tree.js';

export type Attachment = { id: string; name: string; size: number; sha256: string };
export type Citation = { sourceId: string; snapshot: number; locator: string; quote?: string };
// Index within this reader's visible list at baseVersion, plus the exact value they reviewed.
export type CitationRemoval = { index: number; expected: Citation; view?: string };
export type SourceContent = { title: string; url: string; author: string; published: string; text: string };
export type SourceSummary = Omit<SourceContent, 'text'> & {
  id: string;
  version: number;
  collectedAt: number;
  collectorId: string;
  agentName?: string;
  hasText: boolean;
};
export type SourceSnapshot = SourceSummary & { text: string };
export type SourceView = SourceSnapshot & {
  currentVersion: number;
  attachments: Attachment[];
  documents: DocumentRef[];
};
export type SourceList = { items: SourceSummary[]; next: string | null };
export type SourceWrite = SourceContent & {
  requestId: string;
  baseVersion: number;
  documentId?: string;
  documentVersion?: number;
  uploadIds?: string[];
  removeAttachmentIds?: string[];
};
export type SourceReceipt = { id: string; version: number; duplicate: boolean };
export type SourcePermissions = {
  sourceVersion: number;
  baseVersion: number;
  items: { agentId: string; name: string; access: AgentAccess; effective: EffectiveAccess }[];
};
export type SourcePermissionChange = {
  requestId: string; agentId: string; access: EffectiveAccess; baseVersion: number; sourceVersion: number;
};
export type SourceAssociation = {
  requestId: string; sourceId: string; linked: boolean; baseVersion: number; sourceVersion: number;
};
export type DocumentSources = {
  baseVersion: number; sourceVersion: number; items: SourceSummary[];
};
export type UploadStatus = { id: string; offset: number; complete: boolean };
export const sourceLimits = {
  title: 200, url: 2048, author: 200, published: 80, textBytes: 512 * 1024,
  locator: 300, quote: 2000, citations: 100, attachmentName: 200,
  fileBytes: 64 * 1024 * 1024, chunkBytes: 512 * 1024, chunks: 8192, files: 16,
} as const;
export const maxUploadBytes = sourceLimits.chunkBytes * sourceLimits.chunks;
