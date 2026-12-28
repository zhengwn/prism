import type { LibraryPage } from '@prism/contracts';
import type { Scope } from './access.js';
import type { AttachmentStore } from './attachments.js';
import { identifier, PageError } from './page-input.js';
import type { PageStore } from './page-store.js';
import { requestFingerprint } from './requests.js';
import type { SourceStore } from './sources.js';
import type { VisibilityStore } from './visibility.js';

export type PageAccessStore = VisibilityStore & Pick<PageStore, 'library' | 'read'> & {
  attachments: Pick<AttachmentStore, 'list'>;
  sources: Pick<SourceStore, 'citations'>;
};

export function loadPage(store: PageAccessStore, scope: Scope, id: string, version?: number) {
  return loadRevision(store, scope, id, version).page;
}

// Preserve the raw ordered set for the write path. Only page is suitable
// for projection to a reader; hidden citations must survive unrelated edits.
export function loadRevision(store: PageAccessStore, { library, visibility, grant }: Scope, id: string, version?: number) {
  identifier(id);
  visibility?.access(id);
  const stored = store.read(library, id, version);
  if (!stored) throw new PageError('missing');
  // A repository can reuse a row. Never mutate it or trust view-specific
  // evidence on it, including a previous reader's fully populated view.
  const page = { ...stored };
  delete page.attachments;
  delete page.citations;
  delete page.citationView;
  const attachments = store.attachments.list(library, 'document', id, page.version);
  if (attachments.length) page.attachments = attachments.map(file => ({ ...file, name: visibility?.text(file.name) ?? file.name }));
  const citations = store.sources.citations(library, id, page.version);
  const visibleIndices: number[] = [];
  for (const [index, item] of citations.entries()) {
    if (visibility && !visibility.canReadSource(item.sourceId)) continue;
    visibleIndices.push(index);
    (page.citations ??= []).push(visibility ? { ...item, locator: visibility.text(item.locator),
      ...(item.quote && { quote: visibility.text(item.quote) }) } : { ...item });
  }
  if (grant && page.citations) page.citationView = requestFingerprint([id, page.version, page.citations]);
  return { page, citations, visibleIndices };
}

// Use the same route filtering on reads, write conflicts and idempotent retries.
// The write path still needs the original fields for omitted or masked values.
export function projectPage(scope: Scope, page: LibraryPage) {
  if (scope.visibility) {
    const visible = scope.visibility;
    // Writes keep the actual parent even when the connection starts at a
    // subordinate page. Only the outgoing view can hide that parent.
    page.parentId = visible.parent(page.parentId);
    page.title = visible.text(page.title);
    page.markdown = visible.text(page.markdown);
    if (page.agentName) page.agentName = visible.text(page.agentName);
    if (page.tags) page.tags = page.tags.map(tag => visible.text(tag));
    if (page.properties) page.properties = page.properties.map(item => item.state === 'value'
      ? { name: visible.text(item.name), state: item.state, value: visible.text(item.value) }
      : { name: visible.text(item.name), state: item.state });
    delete page.template;
  }
  return page;
}
