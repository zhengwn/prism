import type { DocumentAnchor, DocumentLink, DocumentMatches, PageReferences } from '@prism/contracts';
import type { TreeStore, Visibility } from './visibility.js';
import { fields, identifier, pageLimit, PageError } from './page-input.js';

export interface ReferenceStore {
  index(library: string, id: string, version: number, sourceVersion?: number): void;
  anchors(library: string, id: string, version: number): DocumentAnchor[];
  links(library: string, id: string, version: number, origin?: string): {
    documentId: string; version?: number; anchorId?: string; start: number; end: number;
  }[];
  backlinks(library: string, id: string, allowed: string[] | null, origin?: string): DocumentLink[];
  target(library: string, id: string, version?: number, anchorId?: string): {
    title: string; revision: number; anchorLabel?: string;
  } | undefined;
}

export function lookup(tree: Pick<TreeStore, 'snapshot'>, library: string, query: Record<string, unknown>): DocumentMatches {
  const { query: phrase = '', after, limit } = fields(query, ['query', 'after', 'limit']);
  const size = pageLimit(limit);
  if (typeof phrase !== 'string' || phrase.length > 200) throw new PageError('invalid');
  const { nodes } = tree.snapshot(library);
  const index = new Map(nodes.map(node => [node.id, node]));
  const needle = phrase.trim().toLowerCase();
  const matches = nodes.filter(node => node.title.toLowerCase().includes(needle));
  const cursor = after === undefined ? null : identifier(after);
  const start = cursor === null ? 0 : matches.findIndex(node => node.id === cursor) + 1;
  if (cursor && !start) throw new PageError('missing');
  const items = matches.slice(start, start + size).map(({ id, title, version, parentId }) => {
    const path = [];
    while (parentId) {
      const parent = index.get(parentId);
      if (!parent || path.length >= index.size) throw new PageError('missing');
      path.push({ id: parent.id, title: parent.title });
      parentId = parent.parentId;
    }
    return { id, title, version, path: path.reverse() };
  });
  return { items, next: start + items.length < matches.length ? items.at(-1)!.id : null };
}

export function references(store: Omit<ReferenceStore, 'index'>, library: string, id: string, revision: number,
    currentRevision: number, visibility?: Visibility, origin?: string): PageReferences {
  const anchors = store.anchors(library, id, revision);
  const links: DocumentLink[] = [];
  const seen = new Set<string>();
  for (const { documentId, version, anchorId } of store.links(library, id, revision, origin)) {
    if (visibility && !visibility.parent(documentId)) continue;
    const key = JSON.stringify([documentId, version, anchorId]);
    if (seen.has(key)) continue;
    seen.add(key);
    // A grant covers current pages, never the full history of a linked page.
    const target = store.target(library, documentId, visibility ? undefined : version, anchorId);
    if (!target || (version !== undefined && target.revision !== version)) continue;
    links.push({
      documentId, ...target, ...(version !== undefined && { version }),
      ...(anchorId && { anchorId, ...(target.anchorLabel === undefined && { missingAnchor: true }) }),
    });
  }
  const backlinks = store.backlinks(library, id, visibility?.candidates(undefined) ?? null, origin)
    .filter(link => !visibility || link.version === undefined || link.version === currentRevision);
  if (!visibility) return { documentId: id, revision, currentRevision, anchors, links, backlinks };
  const project = (entry: DocumentLink) => ({
    ...entry, title: visibility.text(entry.title),
    ...(entry.anchorLabel && { anchorLabel: visibility.text(entry.anchorLabel) }),
  });
  return {
    documentId: id, revision, currentRevision,
    anchors: anchors.map(anchor => ({ ...anchor, label: visibility.text(anchor.label) })),
    links: links.map(project), backlinks: backlinks.map(project),
  };
}
