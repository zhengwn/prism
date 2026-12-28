import { metadataLimits, type Property, type SearchRequest } from '@prism/contracts';
import { fields, identifier, PageError, trimmedText } from './page-input.js';

export const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

function kind(value: unknown) {
  if (value !== 'document' && value !== 'source') throw new PageError('invalid');
  return value;
}

export function searchInput(body: unknown, defaultLimit = 20) {
  const data = fields(body, ['query', 'kind', 'mode', 'rootId', 'tag', 'property', 'related', 'limit', 'cursor', 'strict']);
  const { limit = defaultLimit, mode = 'text' } = data;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 50
      || (mode !== 'text' && mode !== 'hybrid')) throw new PageError('invalid');
  const query = data.query === undefined ? '' : trimmedText(data.query, 200, false);
  const filters: SearchRequest = {};
  if (data.strict !== undefined && typeof data.strict !== 'boolean') throw new PageError('invalid');
  if (data.strict) {
    if (mode === 'hybrid') throw new PageError('invalid');
    filters.strict = true;
  }
  if (data.kind !== undefined) filters.kind = kind(data.kind);
  if (data.rootId !== undefined) filters.rootId = identifier(data.rootId);
  if (data.tag !== undefined) filters.tag = trimmedText(data.tag, metadataLimits.tag);
  if (data.property !== undefined) {
    const property = fields(data.property, ['name', 'state', 'value']);
    const name = trimmedText(property.name, metadataLimits.name);
    const states: Property['state'][] = ['value', 'unset', 'unverified', 'not_applicable'];
    const state = states.find(option => option === property.state);
    if (!state && property.state !== undefined) throw new PageError('invalid');
    if (state && state !== 'value' && property.value !== undefined) throw new PageError('invalid');
    filters.property = { name, ...(state && { state }),
      ...(property.value !== undefined && { value: trimmedText(property.value, metadataLimits.value) }) };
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
