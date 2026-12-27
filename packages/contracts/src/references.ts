import type { DocumentRef } from './tree.js';

export type DocumentAnchor = {
  id: string;
  kind: 'section' | 'paragraph';
  start: number;
  end: number;
  depth: number;
  label: string;
};

export type DocumentLink = {
  documentId: string;
  title: string;
  revision: number;
  version?: number;
  anchorId?: string;
  anchorLabel?: string;
  missingAnchor?: boolean;
};

export type PageReferences = {
  readingOrigin?: string;
  documentId: string;
  revision: number;
  currentRevision: number;
  anchors: DocumentAnchor[];
  links: DocumentLink[];
  backlinks: DocumentLink[];
};
export type DocumentMatches = {
  items: (DocumentRef & { version: number; path: DocumentRef[] })[];
  next: string | null;
};

// Internal routing tokens are never a source of authority. Only literal captions remain searchable.
export function filterDocumentTargets(text: string, allowed?: (id: string) => boolean, sourceAllowed?: (id: string) => boolean) {
  return text.replace(/#source\/([a-zA-Z0-9_-]+)(?:\/snapshots\/\d+)?/g,
    (link, id: string) => sourceAllowed?.(id) ? link : '#unavailable')
    .replace(/#doc\/([a-zA-Z0-9_-]+)(?:\/revisions\/\d+)?(?:\/anchors\/[a-zA-Z0-9_-]+)?/g,
      (link, id: string) => allowed?.(id) ? link : '#unavailable');
}

export function referencePath(documentId: string, version?: number, anchorId?: string) {
  return '#doc/' + documentId + (version ? '/revisions/' + version : '') + (anchorId ? '/anchors/' + anchorId : '');
}

export function snapshotPath(sourceId: string, version: number) {
  return '#source/' + sourceId + '/snapshots/' + version;
}
