import { titleLimit, type LibraryPage } from '@prism/contracts';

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

function dataValue(input: object, key: string | number): unknown {
  const field = Object.getOwnPropertyDescriptor(input, key);
  if (!field?.enumerable || !Object.hasOwn(field, 'value')) throw new PageError('invalid');
  return field.value;
}

// Direct Core calls must have the same field semantics as JSON. Fastify
// queries may have an empty shared prototype with a null parent.
export function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new PageError('invalid');
  const prototype = Object.getPrototypeOf(value);
  if (prototype && prototype !== Object.prototype
      && (Object.getPrototypeOf(prototype) !== null || Reflect.ownKeys(prototype).length)) throw new PageError('invalid');
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) throw new PageError('invalid');
    result[key] = dataValue(value, key);
  }
  return result;
}

// Array.map skips holes, which would later be serialized as null in a revision.
export function listInput<T>(input: unknown, parse: (value: unknown) => T, limit = Number.MAX_SAFE_INTEGER) {
  if (!Array.isArray(input) || input.length > limit) throw new PageError('invalid');
  const items: T[] = [];
  for (let i = 0; i < input.length; i++) items.push(parse(dataValue(input, i)));
  return items;
}

export function identifiers(value: unknown, limit?: number) {
  const ids = listInput(value, identifier, limit);
  if (new Set(ids).size !== ids.length) throw new PageError('invalid');
  return ids;
}

export function positive(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new PageError('invalid');
  return value;
}

export function baseRevision(value: unknown, creating: boolean): number {
  if (!creating) return positive(value);
  if (value !== 0) throw new PageError('invalid');
  return 0;
}

// Query parameters use canonical decimal strings. JSON version fields use numbers.
export function positiveParam(value: unknown): number {
  if (typeof value !== 'string' || !/^[1-9]\d{0,15}$/.test(value)) throw new PageError('invalid');
  return positive(Number(value));
}

export function pageLimit(value: unknown, fallback = 30): number {
  const limit = value === undefined ? positive(fallback) : positiveParam(value);
  if (limit > 100) throw new PageError('invalid');
  return limit;
}

// Titles and search strings allow Unicode line separators. Metadata does not.
// In both cases the length limit applies before trimming.
export function trimmedText(value: unknown, limit: number, required = true): string {
  if (typeof value !== 'string' || value.length > limit || /[\p{Cc}\p{Cs}]/u.test(value)) throw new PageError('invalid');
  const text = value.trim();
  if (required && !text) throw new PageError('invalid');
  return text;
}

export function titleInput(value: unknown): string {
  return trimmedText(value, titleLimit);
}

export function singleLine(value: unknown, limit: number, required = true): string {
  if (!required && value === undefined) return '';
  const text = trimmedText(value, limit, required);
  // Also reject separators at the edges, which trimming would otherwise hide.
  if (typeof value === 'string' && /[\p{Zl}\p{Zp}]/u.test(value)) throw new PageError('invalid');
  return text;
}

export function bodyText(value: unknown, maxBytes: number): string {
  if (typeof value !== 'string' || /[\0\p{Cs}]/u.test(value) || Buffer.byteLength(value) > maxBytes) {
    throw new PageError('invalid');
  }
  return value;
}
