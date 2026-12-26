import { createHash, randomUUID } from 'node:crypto';
import { markdownBytes, titleLimit, type LibraryPage, type Children } from '@prism/contracts';

export interface DocumentStore {
  transaction<T>(operation: () => T): T;
  library(ownerId: string): string | undefined;
  read(library: string, id: string, version?: number): LibraryPage | undefined;
  children(library: string, parent: string | null, after: string | null, limit: number): Children['items'];
  replay(library: string, request: string): { id: string; version: number; fingerprint: string } | undefined;
  append(library: string, page: LibraryPage, request: string, fingerprint: string): void;
}

export class PageError extends Error {
  constructor(readonly reason: 'invalid' | 'missing' | 'request_reused' | 'conflict', readonly latest?: LibraryPage) {
    super(reason);
  }
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) throw new PageError('invalid');
  return value;
}

function pageInput(body: unknown, creating: boolean) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new PageError('invalid');
  const allowed = ['requestId', 'baseVersion', 'title', 'markdown'];
  if (creating) allowed.push('parentId');
  if (Object.keys(body).some(k => !allowed.includes(k))) throw new PageError('invalid');
  const { requestId, baseVersion, title, markdown, parentId } = body as Record<string, unknown>;
  if (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion)
      || (creating ? baseVersion !== 0 : baseVersion < 1)) throw new PageError('invalid');
  if (title === undefined && (creating || markdown === undefined)) throw new PageError('invalid');
  if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > titleLimit
      || /[\p{Cc}\p{Cs}]/u.test(title))) throw new PageError('invalid');
  if (markdown !== undefined && (typeof markdown !== 'string' || /\p{Cs}/u.test(markdown)
      || markdown.includes('\0') || Buffer.byteLength(markdown) > markdownBytes)) throw new PageError('invalid');
  return { requestId: identifier(requestId), baseVersion, title: title?.trim(), markdown,
    parentId: parentId == null ? null : identifier(parentId) };
}

export class Documents {
  constructor(private readonly store: DocumentStore) {}

  private library(owner: string) {
    const library = this.store.library(owner);
    if (!library) throw new PageError('missing');
    return library;
  }

  private page(library: string, id: string, version?: number) {
    const page = this.store.read(library, identifier(id), version);
    if (!page) throw new PageError('missing');
    return page;
  }

  read(owner: string, id: string) {
    return this.page(this.library(owner), id);
  }

  list(owner: string, query: Record<string, unknown>): Children {
    const { parentId, after, limit = '50' } = query;
    if (Object.keys(query).some(k => !['parentId', 'after', 'limit'].includes(k))
        || typeof limit !== 'string' || !/^([1-9]\d?|100)$/.test(limit)) throw new PageError('invalid');
    const library = this.library(owner);
    const parent = parentId === undefined ? null : this.page(library, identifier(parentId)).id;
    const cursor = after === undefined ? null : identifier(after);
    if (cursor && this.page(library, cursor).parentId !== parent) throw new PageError('missing');
    const items = this.store.children(library, parent, cursor, Number(limit) + 1);
    const more = items.length > Number(limit);
    if (more) items.pop();
    return { items, next: more ? items.at(-1)!.id : null };
  }

  write(owner: string, id: string | null, body: unknown): LibraryPage {
    const input = pageInput(body, id === null);
    const fingerprint = createHash('sha256').update(JSON.stringify([id, input])).digest('hex');
    return this.store.transaction(() => {
      const library = this.library(owner);
      const previous = this.store.replay(library, input.requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new PageError('request_reused');
        return this.page(library, previous.id, previous.version);
      }
      const current = id === null ? null : this.page(library, id);
      if (current && current.version !== input.baseVersion) throw new PageError('conflict', current);
      if (input.parentId) this.page(library, input.parentId);
      const now = Date.now();
      const page: LibraryPage = {
        id: current?.id ?? randomUUID(), parentId: current?.parentId ?? input.parentId,
        createdAt: current?.createdAt ?? now, updatedAt: now, authorId: owner,
        version: input.baseVersion + 1, title: input.title ?? current!.title,
        markdown: input.markdown ?? current?.markdown ?? '',
      };
      this.store.append(library, page, input.requestId, fingerprint);
      return page;
    });
  }
}
