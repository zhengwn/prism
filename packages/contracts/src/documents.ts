export type PageSummary = {
  id: string;
  parentId: string | null;
  title: string;
  version: number;
  createdAt: number;
  updatedAt: number;
};
export type LibraryPage = PageSummary & { markdown: string; authorId: string };
export type Children = {
  items: (PageSummary & { hasChildren: boolean })[];
  next: string | null;
};
export type PageWrite = {
  requestId: string;
  baseVersion: number;
  title: string;
  markdown: string;
  parentId?: string | null;
};
export const titleLimit = 200;
export const markdownBytes = 512 * 1024;
