import { randomUUID } from 'node:crypto';
import { expect, expectTypeOf, onTestFinished, test, vi } from 'vitest';
import { Agents, createLibrary, Documents, markdownExport, type LibraryServices } from '../../packages/core/src/index.js';
import { DocumentQueries } from '../../packages/core/src/document-queries.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';
import type { documentHandler } from '../../packages/mcp/src/index.js';

const owner = 'owner';
const stamp = (baseVersion = 0) => ({ requestId: randomUUID(), baseVersion });

function fixture() {
  const storage = openMemoryStorage();
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const store = storage.documents;
  const library = createLibrary(store);
  const legacy = new Documents(store);
  const agents = new Agents(storage.agents);
  onTestFinished(() => {
    library.attachments.close();
    legacy.attachments.close();
    storage.close();
  });
  return { store, library, legacy, agents };
}

test('query and MCP contracts exclude unrelated storage and owner operations', () => {
  type Reads = ConstructorParameters<typeof DocumentQueries>[0];
  type Tools = Parameters<typeof documentHandler>[1];
  expectTypeOf<Reads>().not.toHaveProperty('append');
  expectTypeOf<Reads>().not.toHaveProperty('transaction');
  expectTypeOf<Reads['references']>().not.toHaveProperty('index');
  expectTypeOf<Reads['attachments']>().not.toHaveProperty('bind');
  expectTypeOf<Reads['tree']>().not.toHaveProperty('move');
  expectTypeOf<Tools['commands']>().not.toHaveProperty('restore');
  expectTypeOf<Tools['queries']>().not.toHaveProperty('revision');
  expectTypeOf<Tools['reviews']>().not.toHaveProperty('decide');
  expectTypeOf<Tools['sources']>().not.toHaveProperty('grant');
  expectTypeOf<Tools['attachments']>().not.toHaveProperty('inventory');
  expectTypeOf<LibraryServices>().toExtend<Tools>();
  expectTypeOf<Documents>().toExtend<Tools>();
  const { library } = fixture();
  expect(Object.keys(library.commands).sort()).toEqual(['restore', 'write']);
});

test('a query can be constructed with only read operations and no service composition', () => {
  const { store, library } = fixture();
  const page = library.commands.write(owner, null, { ...stamp(), title: 'Report', markdown: 'Line 1\r\nLine 2' });
  const { snapshot, library: findLibrary, read, history, summaries, ancestors, children, search,
    references, tree, attachments, sources } = store;
  const reader = new DocumentQueries({
    snapshot, library: findLibrary, read, history, summaries, ancestors, children, search,
    references: { anchors: references.anchors, links: references.links, backlinks: references.backlinks, target: references.target },
    tree: { topology: tree.topology, browse: tree.browse, lineage: tree.lineage, snapshot: tree.snapshot },
    attachments: { list: attachments.list },
    sources: { access: sources.access, citations: sources.citations },
  });
  expect(reader.read(owner, page.id)).toEqual(page);
  expect(reader.history(owner, page.id, {})).toMatchObject({ currentVersion: 1 });
  expect(reader.references(owner, page.id).anchors[0]?.kind).toBe('paragraph');
});

test('the compatibility facade and service entry share durable receipts but not pending upload state', () => {
  const { store, library, legacy } = fixture();
  const upload = library.attachments.upload(owner, { id: randomUUID(), name: 'proof', size: 1, offset: 0 }, Buffer.from('x'));
  const input = { ...stamp(), title: 'Page', uploadIds: [upload.id] };
  expect(() => legacy.write(owner, null, input)).toThrow('missing');
  const page = library.commands.write(owner, null, input);
  expect(legacy.write(owner, null, input)).toEqual(page);
  const edit = { ...stamp(1), title: 'Next', removeAttachmentIds: [page.attachments![0]!.id] };
  const changed = legacy.write(owner, page.id, edit);
  expect(library.commands.write(owner, page.id, edit)).toEqual(changed);
  const restore = { ...stamp(2), sourceVersion: 1, reason: ' first ' };
  const result = library.commands.restore(owner, page.id, restore);
  expect(legacy.restore(owner, page.id, restore)).toEqual(result);
  expect(result.attachments).toEqual(page.attachments);
  expect(library.queries.readPath(owner, page.id)).toEqual(legacy.readPath(owner, page.id));
  expect(library.queries.history(owner, page.id, {})).toEqual(legacy.history(owner, page.id, {}));
  expect(library.queries.revision(owner, page.id, '2')).toEqual(legacy.revision(owner, page.id, '2'));
  expect(() => library.sources.write(owner, null, { ...stamp(), requestId: input.requestId, title: 'Other', text: 'x' }))
    .toThrow('request_reused');
  expect(markdownExport(store, owner).some(entry => typeof entry.content !== 'string')).toBe(true);
});

test('citation validation reads just the pinned snapshot and no source backlinks, including on replay', () => {
  const { store, library, agents } = fixture();
  const page = library.commands.write(owner, null, { ...stamp(), title: 'Report' });
  const hidden = library.commands.write(owner, null, { ...stamp(), title: 'Hidden' });
  const connection = agents.create(owner, { name: 'Editor', rootId: page.id, access: 'write' });
  const actor = agents.authenticate(connection.apiKey);
  const source = library.sources.write(owner, null, { ...stamp(), documentId: page.id, documentVersion: 1,
    title: 'Proof', text: 'First #doc/' + hidden.id });
  library.sources.write(owner, source.id, { ...stamp(1), title: 'New', text: 'Second' });
  const citation = { sourceId: source.id, snapshot: 1, locator: 'line 1', quote: 'First' };
  const get = vi.spyOn(store.sources, 'get');
  const links = vi.spyOn(store.sources, 'documentIds');
  const citations = vi.spyOn(store.sources, 'citations');
  const change = { ...stamp(1), citation };
  const result = library.commands.write(actor, page.id, change);
  expect(result.citations).toEqual([citation]);
  expect(get).toHaveBeenCalledExactlyOnceWith(store.library(owner), source.id, 1);
  expect(citations).toHaveBeenCalledTimes(2); // one read for each revision
  expect(library.commands.write(actor, page.id, change)).toEqual(result);
  expect(get).toHaveBeenCalledTimes(2);
  expect(links).not.toHaveBeenCalled();
  for (const quote of ['Second', '#doc/' + hidden.id, '#unavailable']) {
    expect(() => library.commands.write(actor, page.id, { ...stamp(2), citation: { ...citation, quote } })).toThrow('invalid');
  }
  const { baseVersion, sourceVersion } = library.sources.permissions(owner, source.id);
  library.sources.grant(owner, source.id, { ...stamp(baseVersion), sourceVersion, agentId: connection.connection.id, access: 'none' });
  expect(() => library.commands.write(actor, page.id, change)).toThrow('missing');
  expect(library.queries.read(actor, page.id).citations).toBeUndefined();
  expect(library.queries.read(owner, page.id).citations).toEqual([citation]);
});

test('approval shares one transaction with the revision and rolls back even after indexing and attachment binding', () => {
  const { store, library, agents } = fixture();
  const page = library.commands.write(owner, null, { ...stamp(), title: 'Report' });
  const { apiKey, connection } = agents.create(owner, { name: 'Reviewer', rootId: page.id, access: 'suggest' });
  const actor = agents.authenticate(apiKey);
  const suggestion = library.reviews.submit(actor, { ...stamp(1), kind: 'child', title: 'Child',
    markdown: 'Proposed', documentId: page.id });
  const decision = { ...stamp(1), decision: 'accept' };
  const generation = store.delivery.generation();
  const end = vi.spyOn(store.reviews, 'decide').mockImplementationOnce(() => { throw new Error('late failure'); });
  const transaction = vi.spyOn(store, 'transaction');
  expect(() => library.reviews.decide(owner, suggestion.submissionId, decision)).toThrow('late failure');
  expect(transaction).toHaveBeenCalledOnce();
  expect(store.delivery.generation()).toBe(generation);
  expect(library.queries.list(owner, { parentId: page.id }).items).toEqual([]);
  expect(library.reviews.list(owner).items[0]?.canAccept).toBe(true);
  end.mockRestore();
  const accepted = library.reviews.decide(owner, suggestion.submissionId, decision);
  expect(library.reviews.decide(owner, suggestion.submissionId, decision)).toEqual(accepted);
  const children = library.queries.list(owner, { parentId: page.id });
  expect(children.items).toHaveLength(1);
  expect(library.queries.read(owner, children.items[0]!.id)).toMatchObject({ authorId: connection.id, markdown: 'Proposed' });
});

test('a single read resolves the same source once across links and citations and checks again after revocation', () => {
  const { library, store, agents } = fixture();
  const page = library.commands.write(owner, null, { ...stamp(), title: 'Shared' });
  const { connection, apiKey } = agents.create(owner, { name: 'Reader', rootId: page.id });
  const actor = agents.authenticate(apiKey);
  const source = library.sources.write(owner, null, { ...stamp(), title: 'Source', text: 'Proof',
    documentId: page.id, documentVersion: 1 });
  const link = '#source/' + source.id;
  for (let i = 1; i <= 12; i++) library.commands.write(owner, page.id, { ...stamp(i), markdown: link,
    citation: { sourceId: source.id, snapshot: 1, locator: link + ' line ' + i } });
  const access = vi.spyOn(store.sources, 'access');
  const visible = library.queries.read(actor, page.id);
  expect(visible.citations).toHaveLength(12);
  expect(visible.markdown).toBe(link);
  expect(access).toHaveBeenCalledOnce();
  const { baseVersion, sourceVersion } = library.sources.permissions(owner, source.id);
  library.sources.grant(owner, source.id, { ...stamp(baseVersion), sourceVersion, agentId: connection.id, access: 'none' });
  access.mockClear();
  const masked = library.queries.read(actor, page.id);
  expect(masked.citations).toBeUndefined();
  expect(masked.markdown).toBe('#unavailable');
  expect(access).toHaveBeenCalledOnce();
});

test('a stale suggestion conflict is filtered just like a document read', () => {
  const { library, agents } = fixture();
  const parent = library.commands.write(owner, null, { ...stamp(), title: 'Private' });
  const ref = '#doc/' + parent.id;
  const page = library.commands.write(owner, null, {
    ...stamp(), parentId: parent.id, title: ref, markdown: ref, tags: [ref],
    properties: [{ name: 'Link', state: 'value', value: ref }],
  });
  const reviewer = agents.authenticate(agents.create(owner, { name: 'Reviewer', rootId: page.id, access: 'suggest' }).apiKey);
  library.commands.write(owner, page.id, { ...stamp(1), markdown: 'Changed ' + ref });
  const latest = library.queries.read(reviewer, page.id);
  expect(latest).toMatchObject({ parentId: null, title: '#unavailable', version: 2 });
  expect(() => library.reviews.submit(reviewer, {
    ...stamp(1), kind: 'child', documentId: page.id, title: 'Draft', markdown: 'New child',
  })).toThrow(expect.objectContaining({ reason: 'conflict', latest }));
  expect(library.reviews.list(owner).items).toEqual([]);
});

test('a reused repository row does not retain an owner citation or a previous reader’s projection', () => {
  const { library, store, agents } = fixture();
  const parent = library.commands.write(owner, null, { ...stamp(), title: 'Parent' });
  const source = library.sources.write(owner, null, { ...stamp(), title: 'Private', text: 'Proof' });
  const citation = { sourceId: source.id, snapshot: 1, locator: 'p.1', quote: 'Proof' };
  const route = '#doc/' + parent.id;
  const saved = library.commands.write(owner, null, {
    ...stamp(), parentId: parent.id, title: route, markdown: route + '\n\nSecond paragraph', tags: [route], citation,
  });
  const actor = agents.authenticate(agents.create(owner, { name: 'Reader', rootId: saved.id }).apiKey);
  const anchor = library.queries.references(owner, saved.id).anchors[0]!;
  // A read-only adapter may return the same immutable row repeatedly.
  const shared = structuredClone(saved);
  const reader = new DocumentQueries({ ...store, read: () => shared });
  const view = reader.read(actor, saved.id, anchor.id);
  expect(view).not.toHaveProperty('citations');
  expect(view).not.toHaveProperty('citationView');
  expect(view).toMatchObject({ title: '#unavailable', parentId: null, markdown: '#unavailable' });
  expect(shared).toEqual(saved);
  expect(reader.read(owner, saved.id)).toEqual(saved);
  Object.freeze(shared);
  expect(reader.read(actor, saved.id).markdown).toContain('Second paragraph');
});

test('an edit below a hidden parent retains the real parent in the write sent to the repository', () => {
  const { library, store, agents } = fixture();
  const parent = library.commands.write(owner, null, { ...stamp(), title: 'Private' });
  const page = library.commands.write(owner, null, { ...stamp(), parentId: parent.id, title: 'Shared' });
  const actor = agents.authenticate(agents.create(owner, { name: 'Writer', rootId: page.id, access: 'write' }).apiKey);
  const append = vi.spyOn(store, 'append');
  const receipt = library.commands.write(actor, page.id, { ...stamp(1), append: 'Revised' });
  expect(receipt.parentId).toBeNull();
  expect(append.mock.calls[0]?.[1].parentId).toBe(parent.id);
  expect(library.queries.read(owner, page.id).parentId).toBe(parent.id);
});

test('reading references does not rewrite cached anchor or backlink labels for the next reader', () => {
  const { library, store, agents } = fixture();
  const hidden = library.commands.write(owner, null, { ...stamp(), title: 'Private' });
  const page = library.commands.write(owner, null, { ...stamp(), title: 'Shared', markdown: 'Text' });
  const actor = agents.authenticate(agents.create(owner, { name: 'Reader', rootId: page.id }).apiKey);
  const route = '#doc/' + hidden.id;
  const anchor = { ...library.queries.references(owner, page.id).anchors[0]!, label: route };
  const backlink = { documentId: page.id, title: route, revision: 1, anchorLabel: route };
  const queries = new DocumentQueries({
    ...store, references: { ...store.references, anchors: () => [anchor], backlinks: () => [backlink] },
  });
  const view = queries.references(actor, page.id);
  expect(view.anchors[0]?.label).toBe('#unavailable');
  expect(view.backlinks[0]).toMatchObject({ title: '#unavailable', anchorLabel: '#unavailable' });
  const full = queries.references(owner, page.id);
  expect(full.anchors[0]?.label).toBe(route);
  expect(full.backlinks[0]).toMatchObject({ title: route, anchorLabel: route });
});

test('citation position survives adapters sharing identical objects on either side of a hidden pin', () => {
  const { library, store, agents } = fixture();
  const page = library.commands.write(owner, null, { ...stamp(), title: 'Paper' });
  const actor = agents.authenticate(agents.create(owner, { name: 'Writer', rootId: page.id, access: 'write' }).apiKey);
  const shared = library.sources.write(owner, null, { ...stamp(), documentId: page.id,
    documentVersion: 1, title: 'Shared', text: 'Shared' });
  const other = library.sources.write(owner, null, { ...stamp(), title: 'Hidden', text: 'Hidden' });
  const citation = { sourceId: shared.id, snapshot: 1, locator: 'p.1' };
  const hidden = { ...citation, sourceId: other.id };
  library.commands.write(owner, page.id, { ...stamp(1), citation });
  library.commands.write(owner, page.id, { ...stamp(2), citation: hidden });
  library.commands.write(owner, page.id, { ...stamp(3), citation });
  const get = store.sources.citations;
  vi.spyOn(store.sources, 'citations').mockImplementation((lib, id, version) =>
    version === 4 ? [citation, hidden, citation] : get(lib, id, version));
  const view = library.queries.read(actor, page.id);
  const replacement = { ...citation, locator: 'p.2' };
  library.commands.write(actor, page.id, { ...stamp(4),
    removeCitation: { index: 1, expected: citation, view: view.citationView }, citation: replacement });
  expect(library.queries.read(owner, page.id).citations).toEqual([citation, hidden, replacement]);
});
