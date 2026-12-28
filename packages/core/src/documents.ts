import type { ObjectBackend } from './delivery.js';
import { createLibrary, type DocumentStore, type LibraryServices } from './library.js';
import type { EmbeddingProvider } from './semantic.js';

// Compatibility for existing callers of new Documents(store, ...). Application
// adapters use createLibrary directly and declare only the services they need.
export class Documents {
  private readonly services: LibraryServices;

  constructor(store: DocumentStore, maxBytes?: number, embedding?: EmbeddingProvider, backend?: ObjectBackend,
      readingOrigin?: () => string) {
    this.services = createLibrary(store, { maxAttachmentBytes: maxBytes, embedding, backend, readingOrigin });
  }

  get queries() { return this.services.queries; }
  get commands() { return this.services.commands; }
  get tree() { return this.services.tree; }
  get templates() { return this.services.templates; }
  get attachments() { return this.services.attachments; }
  get sources() { return this.services.sources; }
  get trash() { return this.services.trash; }
  get discovery() { return this.services.discovery; }
  get skills() { return this.services.skills; }
  get reviews() { return this.services.reviews; }

  read(...args: Parameters<LibraryServices['queries']['read']>) { return this.queries.read(...args); }
  readPath(...args: Parameters<LibraryServices['queries']['readPath']>) { return this.queries.readPath(...args); }
  list(...args: Parameters<LibraryServices['queries']['list']>) { return this.queries.list(...args); }
  search(...args: Parameters<LibraryServices['queries']['search']>) { return this.queries.search(...args); }
  history(...args: Parameters<LibraryServices['queries']['history']>) { return this.queries.history(...args); }
  revision(...args: Parameters<LibraryServices['queries']['revision']>) { return this.queries.revision(...args); }
  references(...args: Parameters<LibraryServices['queries']['references']>) { return this.queries.references(...args); }
  lookup(...args: Parameters<LibraryServices['queries']['lookup']>) { return this.queries.lookup(...args); }
  write(...args: Parameters<LibraryServices['commands']['write']>) { return this.commands.write(...args); }
  restore(...args: Parameters<LibraryServices['commands']['restore']>) { return this.commands.restore(...args); }
}
