import { Attachments, type AttachmentStore, type InventoryStore } from './attachments.js';
import type { DeliveryStore, ObjectBackend } from './delivery.js';
import { DocumentCommands } from './document-commands.js';
import { DocumentQueries } from './document-queries.js';
import type { PageStore } from './page-store.js';
import type { ReferenceStore } from './references.js';
import { Reviews, type ReviewStore } from './reviews.js';
import { Search, type SearchIndex } from './search.js';
import type { EmbeddingProvider } from './semantic.js';
import { Skills, type SkillStore } from './skills.js';
import { Sources, type SourceStore } from './sources.js';
import { Templates, type TemplateStore } from './templates.js';
import { Trash, type TrashStore } from './trash.js';
import { DocumentTree } from './tree.js';
import type { TreeStore } from './visibility.js';

// Only the composition root needs the complete set of repositories. All
// services share one storage instance and therefore one transaction boundary.
export interface DocumentStore extends PageStore {
  delivery: DeliveryStore;
  reviews: ReviewStore;
  skills: SkillStore;
  searchIndex: SearchIndex;
  trash: TrashStore;
  sources: SourceStore;
  attachments: AttachmentStore;
  inventory: InventoryStore;
  tree: TreeStore;
  references: ReferenceStore;
  templates: TemplateStore;
}

export type LibraryOptions = {
  maxAttachmentBytes?: number | undefined;
  embedding?: EmbeddingProvider | undefined;
  backend?: ObjectBackend | undefined;
  readingOrigin?: (() => string) | undefined;
};

export function createLibrary(store: DocumentStore, options: LibraryOptions = {}) {
  const { maxAttachmentBytes, embedding, backend, readingOrigin } = options;
  const tree = new DocumentTree(store);
  const attachments = new Attachments(store, maxAttachmentBytes, backend);
  const sources = new Sources(store, (owner, id) => tree.permissions(owner, id, false).items, attachments);
  const queries = new DocumentQueries(store, readingOrigin);
  const revisions = new DocumentCommands(store, attachments, sources, queries);
  // Accepting a suggestion must go through Reviews' live checks and transaction.
  // Do not expose the internal commit callback to HTTP or MCP.
  const reviews = new Reviews(store, (owner, proposal) => revisions.accept(owner, proposal));
  return {
    queries,
    commands: { write: revisions.write.bind(revisions), restore: revisions.restore.bind(revisions) },
    tree, attachments, sources, reviews,
    trash: new Trash(store),
    skills: new Skills(store),
    templates: new Templates(store),
    discovery: new Search(store, embedding, readingOrigin),
  };
}

export type LibraryServices = ReturnType<typeof createLibrary>;
