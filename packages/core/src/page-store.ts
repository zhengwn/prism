import type { Children, DocumentRef, LibraryPage, PageSummary, RevisionList } from '@prism/contracts';

// The page repository and its transaction boundary. Domain stores are separate
// contracts and are combined only at application assembly.
export interface PageStore {
  transaction<T>(operation: () => T): T;
  snapshot<T>(read: () => T): T;
  inTransaction(): boolean;
  library(ownerId: string): string | undefined;
  read(library: string, id: string, version?: number): LibraryPage | undefined;
  ancestors(library: string, parent: string): DocumentRef[];
  history(library: string, id: string, before: number | null, limit: number): RevisionList['items'];
  recordRestore(library: string, id: string, version: number, sourceVersion: number, reason: string): void;
  children(library: string, parent: string | null, after: string | null, limit: number): Children['items'];
  replay(library: string, request: string): { id: string; version: number; fingerprint: string } | undefined;
  summaries(library: string, ids: string[]): PageSummary[];
  search(library: string, ids: string[], query: string, cursor: string | null, limit: number): {
    documentId: string; title: string; revision: number; snippet: string;
  }[];
  append(library: string, page: LibraryPage, request: string, fingerprint: string, owner: string, agent: string | null): void;
}
