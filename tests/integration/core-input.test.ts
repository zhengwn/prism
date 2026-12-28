import { expect, onTestFinished, test } from 'vitest';
import { Agents, Documents, PageError } from '../../packages/core/src/index.js';
import { baseRevision, bodyText, fields, pageLimit, positive, positiveParam, singleLine } from '../../packages/core/src/page-input.js';
import { searchInput } from '../../packages/core/src/search-input.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const owner = 'owner';
const create = { baseVersion: 0, requestId: 'new' };

function fixture() {
  const storage = openMemoryStorage();
  storage.auth.createOwner(owner, 'Test', 'disabled');
  const docs = new Documents(storage.documents);
  onTestFinished(() => { docs.attachments.close(); storage.close(); });
  return { docs, agents: new Agents(storage.agents) };
}

test('field validation rejects non-objects and extra keys without dropping optional or nested fields', () => {
  const input = { title: ' Before ', markdown: undefined };
  expect(fields(input, ['title', 'markdown'])).toEqual(input);
  for (const value of [null, undefined, false, 1, '', [], { ownerId: 'x' }, { access: undefined }]) {
    expect(() => fields(value, ['title'])).toThrow(PageError);
  }
  expect(() => searchInput({ related: { kind: 'source', id: 's', access: 'write' } })).toThrow('invalid');
});

test('only own data fields can contribute to a write and its receipt', () => {
  const { docs } = fixture();
  const input = { ...create, title: 'Page', markdown: undefined };
  const inherited = Object.assign(Object.create({ append: 'unreviewed' }), input);
  const hidden = Object.defineProperty({ ...input }, 'append', { value: 'unreviewed' });
  const getter = Object.defineProperty({ ...input }, 'title', { enumerable: true, get() { throw new Error('read'); } });
  for (const raw of [inherited, hidden, getter]) {
    expect(() => docs.write(owner, null, raw)).toThrow('invalid');
  }
  const page = docs.write(owner, null, Object.assign(Object.create(null), input));
  expect(docs.write(owner, null, input)).toEqual(page);
  // Fastify's query parser uses an empty shared prototype with a null parent.
  const query = Object.assign(Object.create(Object.create(null)), { limit: '1' });
  expect(docs.list(owner, query).items[0]?.id).toBe(page.id);
});

test('sparse arrays cannot persist null metadata, consume request IDs or skip permission validation', () => {
  const { docs, agents } = fixture();
  const hole = Array(1);
  for (const key of ['tags', 'properties', 'uploadIds']) {
    expect(() => docs.write(owner, null, { ...create, title: 'Page', [key]: hole })).toThrow('invalid');
  }
  for (const key of ['fields', 'agentIds']) {
    expect(() => docs.templates.write(owner, null, { ...create, name: 'Template', markdown: '', [key]: hole }))
      .toThrow('invalid');
  }
  expect(() => docs.skills.write(owner, null, { ...create, action: 'publish', agentIds: hole,
    name: 'Instructions', description: 'Description', body: 'Read first.' })).toThrow('invalid');
  const root = docs.write(owner, null, { ...create, title: 'Page' });
  const { connection } = agents.create(owner, { rootId: root.id, name: 'Reader' });
  const { baseVersion, treeVersion, sourceVersion } = docs.tree.permissions(owner, root.id);
  const rule = { requestId: 'policy', baseVersion, treeVersion, sourceVersion, agentId: connection.id, setting: 'none' };
  expect(() => docs.tree.apply(owner, root.id, 'permissions', { ...rule, syncSourceIds: hole })).toThrow('invalid');
  expect(docs.tree.apply(owner, root.id, 'permissions', { ...rule, syncSourceIds: [] })).toMatchObject({ documentId: root.id });
  expect(() => docs.tree.apply(owner, root.id, 'permissions', { ...rule, syncSourceIds: ['same', 'same'] }))
    .toThrow('request_reused');
});

test('citation echoes compare exact own fields across ordinary and null-prototype records', () => {
  const { docs } = fixture();
  const source = docs.sources.write(owner, null, { ...create, requestId: 'source', title: 'Source', text: 'Body' });
  const citation = { sourceId: source.id, snapshot: 1, locator: 'p.1' };
  const root = docs.write(owner, null, { ...create, title: 'Review', citation });
  const remove = (expected: object) => docs.write(owner, root.id, {
    requestId: 'remove', baseVersion: 1, removeCitation: { index: 0, expected },
  });
  expect(() => remove({ ...citation, extra: undefined })).toThrow('invalid');
  expect(() => remove({ ...citation, quote: undefined })).toThrow('stale_preview');
  expect(() => remove({ ...citation, quote: '' })).toThrow('invalid');
  expect(() => remove({ ...citation, locator: 'p.1 ' })).toThrow('stale_preview');
  const changed = remove(Object.assign(Object.create(null), citation));
  expect(changed.citations).toBeUndefined();
  expect(remove(citation)).toEqual(changed);
});

test('write versions are JSON numbers while cursor and page parameters are canonical decimal strings', () => {
  const max = Number.MAX_SAFE_INTEGER;
  expect(baseRevision(0, true)).toBe(0);
  expect(baseRevision(max, false)).toBe(max);
  expect(positiveParam(String(max))).toBe(max);
  for (const invalid of [null, undefined, 0, -1, 1.2, Infinity, NaN, true, '1', max + 1]) {
    expect(() => positive(invalid)).toThrow('invalid');
  }
  for (const invalid of [null, false, '0', 1]) expect(() => baseRevision(invalid, true)).toThrow('invalid');
  for (const invalid of [null, '0', '-1', '01', '+1', ' 1', '1.0', '1e1', '1\n', '１', 1, ['1'], String(max + 1)]) {
    expect(() => positiveParam(invalid)).toThrow('invalid');
    expect(() => pageLimit(invalid)).toThrow('invalid');
  }
  expect(pageLimit('100')).toBe(100);
  expect(() => pageLimit('101')).toThrow('invalid');
  expect(searchInput({ limit: 50 }).limit).toBe(50);
  for (const limit of [51, '50']) expect(() => searchInput({ limit })).toThrow('invalid');
});

test('list operations retain their different default page sizes and provide a cursor at each boundary', () => {
  const { docs, agents } = fixture();
  const root = docs.write(owner, null, { ...create, title: 'Project' });
  const actor = agents.authenticate(agents.create(owner, { rootId: root.id, name: 'A', access: 'suggest' }).apiKey);
  for (let i = 0; i < 50; i++) {
    const name = 'Item ' + i;
    docs.write(owner, null, { requestId: 'd' + i, baseVersion: 0, title: name });
    if (i >= 31) continue;
    docs.templates.write(owner, null, { requestId: 't' + i, baseVersion: 0, name, markdown: '' });
    docs.sources.write(owner, null, { requestId: 's' + i, baseVersion: 0, title: name, text: name });
    docs.skills.write(owner, null, { requestId: 'k' + i, baseVersion: 0, action: 'draft', name, description: name, body: name });
    docs.reviews.submit(actor, { kind: 'child', requestId: 'r' + i, baseVersion: 1, documentId: root.id, title: name, markdown: name });
  }
  for (const [page, count] of [
    [docs.list(owner, {}), 50], [docs.sources.list(owner), 30], [docs.templates.list(owner), 30],
    [docs.skills.list(owner), 30], [docs.reviews.list(owner), 20], [docs.reviews.changes(owner), 20],
  ] as const) {
    expect(page.items).toHaveLength(count);
    expect(page.next).toBeTruthy();
  }
});

test('byte limits preserve raw Markdown while metadata rejects separators even at trimmed edges', () => {
  const raw = ' 💡\r\n中 ';
  const bytes = Buffer.byteLength(raw);
  expect(bodyText(raw, bytes)).toBe(raw);
  expect(() => bodyText(raw, bytes - 1)).toThrow('invalid');
  for (const value of ['\0', '\ud800', '\udfff']) expect(() => bodyText(value, 9)).toThrow('invalid');
  expect(singleLine(undefined, 10, false)).toBe('');
  expect(singleLine('  甲  ', 5)).toBe('甲');
  for (const invalid of [null, '  甲  ', '甲\u2028', '\u2029甲', '\t甲']) {
    expect(() => singleLine(invalid, 4, false)).toThrow('invalid');
  }
  expect(searchInput({ query: '  甲\u2028乙  ' }).terms).toEqual(['甲', '乙']);
});

test('metadata normalizes before replay while proposed titles keep the original request identity', () => {
  const { docs, agents } = fixture();
  const title = '  甲\u2028乙  ';
  const markdown = '  内容\r\n';
  const root = docs.write(owner, null, { ...create, title, markdown });
  expect(root).toMatchObject({ title: title.trim(), markdown });
  expect(() => docs.sources.write(owner, null, { ...create, requestId: 'source', title, text: markdown })).toThrow('invalid');
  const template = { ...create, requestId: 'template', name: ' 甲 ', markdown };
  const saved = docs.templates.write(owner, null, template);
  expect(docs.templates.write(owner, null, { ...template, name: '甲', description: '' })).toEqual(saved);
  expect(() => docs.templates.write(owner, null, { ...template, markdown: markdown.trim() })).toThrow('request_reused');
  const actor = agents.authenticate(agents.create(owner, { rootId: root.id, name: 'A', access: 'suggest' }).apiKey);
  const proposal = { kind: 'child', requestId: 'suggest', baseVersion: 1, documentId: root.id, title, markdown };
  const receipt = docs.reviews.submit(actor, proposal);
  expect(docs.reviews.submit(actor, proposal)).toEqual(receipt);
  expect(docs.reviews.list(owner).items[0]).toMatchObject({ title: title.trim(), markdown });
  expect(() => docs.reviews.submit(actor, { ...proposal, title: title.trim() })).toThrow('request_reused');
});
