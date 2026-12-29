import type { Health } from '@prism/contracts';

export interface Storage {
  readonly temporary?: boolean;
  check(): boolean;
  close(): void;
}

/** Single source of public readiness for the HTTP and MCP adapters. */
export class PrismService {
  constructor(readonly version: string, private readonly storage: Storage) {}

  health(): Health {
    return {
      service: 'prism',
      version: this.version,
      status: this.storage.check() ? 'ok' : 'unavailable',
    };
  }

  close(): void {
    this.storage.close();
  }
}

export { OwnerAuth, sessionLifetime, type AuthStore } from './auth.js';

export { Documents } from './documents.js';
export { PageError } from './page-input.js';
export { createLibrary, type DocumentStore, type LibraryServices, type LibraryOptions } from './library.js';

export { Agents, AgentError, oauthDigest, type AgentSession, type AgentStore } from './agents.js';

export { TemplateConflict, Templates } from './templates.js';

export type { EmbeddingProvider } from './semantic.js';
export { searchContextLimits } from './search-context.js';

export { SkillChanged } from './skills.js';
export { officialSkillBody, officialSkillInfo } from './official-skill.js';

export { migrateAttachments, type ObjectBackend, type StoredObject, type DeliveryStore, type ExportDigest } from './delivery.js';

export { markdownExport, type ExportFile, type MarkdownStore } from './markdown-export.js';
