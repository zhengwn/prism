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

export { Documents, PageError, type DocumentStore } from './documents.js';
