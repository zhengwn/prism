import type { LibraryPage } from '@prism/contracts';

export class PageError extends Error {
  constructor(readonly reason: 'invalid' | 'missing' | 'request_reused' | 'conflict' | 'stale_preview' | 'anchor_missing' | 'cursor_changed'
    | 'too_large' | 'limited' | 'parent_trashed' | 'attachment_unavailable', readonly latest?: LibraryPage) {
    super(reason);
  }
}

export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw new PageError('invalid');
  return value;
}
