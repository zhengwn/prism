import type { LibraryPage, RevisionSummary } from './documents.js';
import type { DocumentRef } from './tree.js';

export type ParagraphChange = { anchorId: string; markdown: string };
export type ProposalInput = { requestId: string; documentId: string; baseVersion: number } & (
  { kind: 'child'; title: string; markdown: string } | ({ kind: 'paragraph' } & ParagraphChange)
);
export type Proposal = Omit<ProposalInput, 'requestId'> & {
  id: string; agentId: string; agentName: string; createdAt: number;
  status: 'pending' | 'accepted' | 'rejected'; decidedAt?: number;
  result?: { documentId: string; version: number };
} & ({ kind: 'child'; title: string } | { kind: 'paragraph'; anchorId: string; before: string });
export type ProposalView = Proposal & { target: DocumentRef | null; currentVersion: number | null; canAccept: boolean };
export type ProposalList = { items: ProposalView[]; next: string | null };
export type ReviewDecision = { requestId: string; baseVersion: number; decision: 'accept' | 'reject' };
export type ChangeKind = 'created' | 'title' | 'body' | 'metadata' | 'attachments' | 'citations' | 'restore' | 'suggestion';
export type DocumentChange = RevisionSummary & {
  documentId: string;
  path: DocumentRef[];
  changes: ChangeKind[];
  currentVersion: number;
};
export type ChangeList = { items: DocumentChange[]; next: string | null; authors: { id: string; name: string }[] };
export type Confirmation = Pick<LibraryPage, 'id' | 'version'> & { confirmedAt: number };
