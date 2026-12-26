import { metadataLimits, type Property, type SearchRequest } from '@prism/contracts';
import { identifier, PageError } from './page-input.js';

export const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

function fields(value: unknown, keys: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(field => !keys.includes(field))) throw new PageError('invalid');
  return value as Record<string, unknown>;
}

function text(value: unknown, length: number, empty = false) {
  if (typeof value !== 'string' || value.length > length || /[\p{Cs}\p{Cc}]/u.test(value)
      || (!empty && !value.trim())) throw new PageError('invalid');
  return value.trim();
}
function kind(value: unknown) {
  if (value !== 'document' && value !== 'source') throw new PageError('invalid');
  return value;
}

export function searchInput(body: unknown) {
  const data = fields(body, ['query', 'kind', 'mode', 'rootId', 'tag', 'property', 'related', 'limit', 'cursor']);
  const { limit = 20, mode = 'text' } = data;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50
      || (mode !== 'text' && mode !== 'hybrid')) throw new PageError('invalid');
  const query = data.query === undefined ? '' : text(data.query, 200, true);
  const filters: SearchRequest = {};
  if (data.kind !== undefined) filters.kind = kind(data.kind);
  if (data.rootId !== undefined) filters.rootId = identifier(data.rootId);
  if (data.tag !== undefined) filters.tag = text(data.tag, metadataLimits.tag);
  if (data.property !== undefined) {
    const property = fields(data.property, ['name', 'state', 'value']);
    const name = text(property.name, metadataLimits.name);
    const states: Property['state'][] = ['value', 'unset', 'unverified', 'not_applicable'];
    const state = states.find(option => option === property.state);
    if (!state && property.state !== undefined) throw new PageError('invalid');
    if (state && state !== 'value' && property.value !== undefined) throw new PageError('invalid');
    filters.property = { name, ...(state && { state }),
      ...(property.value !== undefined && { value: text(property.value, metadataLimits.value) }) };
  }
  if (filters.kind === 'source' && (filters.tag || filters.property || filters.rootId)) throw new PageError('invalid');
  if (data.related !== undefined) {
    const target = fields(data.related, ['kind', 'id']);
    filters.related = { kind: kind(target.kind), id: identifier(target.id) };
  }
  const cursor = data.cursor === undefined ? undefined : identifier(data.cursor);
  return { ...filters, mode, limit, query, cursor, terms: [...new Set(normalize(query).split(/\s+/u).filter(Boolean))] };
}

export type SearchInput = ReturnType<typeof searchInput>;
