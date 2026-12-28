import { randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { Agents, Documents } from '../../packages/core/src/index.js';
import type { Property, SourceContent } from '../../packages/contracts/src/index.js';
import { openMemoryStorage, openStorage } from '../../packages/database/src/index.js';

const read = 'prism_read_document';
const references = 'prism_list_references';
const changed = { code: 'cursor_changed' };
type Cursor = { nextCursor: string };

function parallelLibrary() {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'prism-read-snapshot-'));
  const primary = openStorage(temp.path);
  const secondary = openStorage(temp.path, { create: false });
  onTestFinished(() => { secondary.close(); primary.close(); temp.remove(); });
  const owner = 'owner';
  primary.auth.createOwner(owner, 'Tester', 'disabled');
  const store = primary.documents;
  const docs = new Documents(store);
  const create = (id: string) => store.transaction(() => {
    const page = { id, title: id, version: 1, parentId: null, authorId: owner, markdown: '', createdAt: 1, updatedAt: 1 };
    store.append(store.library(owner)!, page, id, 'sample', owner, null);
    return page;
  });
  const a = create('First');
  const b = create('Second');
  const agents = new Agents(primary.agents);
  const { connection, apiKey } = agents.create(owner, { name: 'Reader', rootId: a.id });
  const actor = agents.authenticate(apiKey);
  return { docs, store, agents, owner, actor, a, b, connection, other: secondary.documents };
}

test('a citation replacement cannot pair the old permission impact with the new source version', () => {
  const { docs, store, owner, a, connection, other } = parallelLibrary();
  function pin(title: string) {
    const source = docs.sources.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title, text: title });
    const { sourceVersion, baseVersion } = docs.sources.permissions(owner, source.id);
    docs.sources.grant(owner, source.id, { requestId: randomUUID(), sourceVersion, baseVersion, access: 'read', agentId: connection.id });
    return { sourceId: source.id, snapshot: 1, locator: title };
  }
  const before = pin('Original');
  const after = pin('Replacement');
  const child = docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0,
    title: 'Child', parentId: a.id, citation: before });
  const original = docs.tree.permissions(owner, a.id);
  const snapshot = store.tree.snapshot;
  vi.spyOn(store.tree, 'snapshot').mockImplementationOnce(library => {
    const state = snapshot(library);
    new Documents(other).write(owner, child.id, { requestId: randomUUID(), baseVersion: 1,
      removeCitation: { index: 0, expected: before }, citation: after });
    return state;
  });
  const pending = docs.tree.permissions(owner, a.id);
  expect(pending).toEqual(original);
  expect(docs.tree.permissions(owner, a.id).items[0]?.retainedSources).toMatchObject([{ id: after.sourceId }]);
  expect(() => docs.tree.apply(owner, a.id, 'permissions', {
    requestId: randomUUID(), treeVersion: pending.treeVersion, baseVersion: pending.baseVersion,
    sourceVersion: pending.sourceVersion, syncSourceIds: [], agentId: connection.id, setting: 'none',
  })).toThrow('stale_preview');
});

test.each(['move', 'source grants'])('%s preview keeps its original snapshot during a file removal', kind => {
  const { docs, store, owner, a, b, other } = parallelLibrary();
  const upload = docs.attachments.upload(owner, { id: randomUUID(), name: 'A', offset: 0, size: 1 }, Buffer.from('A'));
  const source = docs.sources.write(owner, null, { requestId: randomUUID(), baseVersion: 0,
    documentId: a.id, documentVersion: 1, title: 'Paper', text: 'Evidence', uploadIds: [upload.id] });
  const file = docs.sources.read(owner, source.id).attachments[0]!;
  const preview = () => kind === 'move' ? docs.tree.preview(owner, a.id, { parentId: b.id })
    : docs.sources.permissions(owner, source.id);
  const original = preview();
  const remove = () => new Documents(other).sources.write(owner, source.id, { requestId: randomUUID(), baseVersion: 1,
    title: 'Changed', text: 'Evidence', removeAttachmentIds: [file.id] });
  if (kind === 'move') {
    const snapshot = store.tree.snapshot;
    vi.spyOn(store.tree, 'snapshot').mockImplementationOnce(library => {
      const state = snapshot(library);
      remove();
      return state;
    });
  } else {
    const get = store.sources.get;
    vi.spyOn(store.sources, 'get').mockImplementationOnce((...args) => {
      const item = get(...args);
      remove();
      return item;
    });
  }
  expect(preview()).toEqual(original);
  expect(preview()).not.toEqual(original);
});

test('a concurrent attachment edit cannot produce a historical version ahead of its own head', () => {
  const { docs, store, owner, a, other } = parallelLibrary();
  const upload = docs.attachments.upload(owner, { id: randomUUID(), name: 'A', offset: 0, size: 1 }, Buffer.from('A'));
  const v2 = docs.write(owner, a.id, { requestId: randomUUID(), baseVersion: 1, uploadIds: [upload.id] });
  const read = store.read;
  vi.spyOn(store, 'read').mockImplementationOnce((...args) => {
    const page = read(...args);
    new Documents(other).write(owner, a.id, { requestId: randomUUID(), baseVersion: 2,
      removeAttachmentIds: [v2.attachments![0]!.id] });
    return page;
  });
  expect(() => docs.revision(owner, a.id, '3')).toThrow('missing');
  expect(docs.revision(owner, a.id, '3')).toMatchObject({ version: 3, currentVersion: 3 });
  expect(docs.revision(owner, a.id, '2').attachments).toEqual(v2.attachments);
});

test('proposals on a single page use the same document revision while an edit commits', () => {
  const { docs, store, agents, owner, a, other } = parallelLibrary();
  const author = agents.authenticate(agents.create(owner, { name: 'Reviewer', rootId: a.id, access: 'suggest' }).apiKey);
  for (const title of ['Alpha', 'Beta']) docs.reviews.submit(author, {
    requestId: title, baseVersion: 1, documentId: a.id, kind: 'child', title, markdown: 'Draft',
  });
  const read = store.read;
  vi.spyOn(store, 'read').mockImplementationOnce((...args) => {
    const page = read(...args);
    new Documents(other).write(owner, a.id, { requestId: 'edit', baseVersion: 1, title: 'Latest' });
    return page;
  });
  const versions = () => docs.reviews.list(owner).items.map(item => [item.currentVersion, item.canAccept]);
  expect(versions()).toEqual([[1, true], [1, true]]);
  expect(versions()).toEqual([[2, false], [2, false]]);
});

test.each(['template', 'template list', 'skill', 'skill list', 'source', 'source list', 'linked sources'])(
  '%s resolves both document references in a single read snapshot', kind => {
    const { docs, store, owner, actor, a, b, connection, other } = parallelLibrary();
    const first = '#doc/' + a.id;
    const second = '#doc/' + b.id;
    const name = first + ' and ' + second;
    const shared = { name, description: 'test', agentIds: [connection.id], baseVersion: 0 };
    const template = docs.templates.write(owner, null, { ...shared, requestId: 'template', markdown: '' });
    const rule = docs.skills.write(owner, null, { ...shared, requestId: 'rule', action: 'publish', body: 'test' });
    const source = docs.sources.write(owner, null, { title: name, requestId: 'source', text: 'test', baseVersion: 0,
      documentId: a.id, documentVersion: 1 });
    const get = () => {
      switch (kind) {
        case 'template': return docs.templates.get(actor, template.id).name;
        case 'template list': return docs.templates.list(actor).items[0]!.name;
        case 'skill': return docs.skills.get(actor, rule.id).name;
        case 'skill list': return docs.skills.list(actor).items[0]!.name;
        case 'source': return docs.sources.read(actor, source.id).title;
        case 'source list': return docs.sources.list(actor).items[0]!.title;
        case 'linked sources': return docs.sources.linked(actor, a.id).items[0]!.title;
        default: throw new Error('Unknown read');
      }
    };
    const lineage = store.tree.lineage;
    const switchRoots = vi.spyOn(store.tree, 'lineage').mockImplementationOnce((...args) => {
      const rows = lineage(...args);
      other.transaction(() => {
        const library = other.library(owner)!;
        other.tree.setPermission(library, a.id, connection.id, 'none');
        other.tree.setPermission(library, b.id, connection.id, 'read');
      });
      return rows;
    });
    expect(get()).toBe(first + ' and #unavailable');
    expect(switchRoots).toHaveBeenCalled();
    if (kind === 'linked sources') expect(get).toThrow('missing');
    else expect(get()).toBe('#unavailable and ' + second);
  },
);

function fixture() {
  const storage = openMemoryStorage();
  const app = buildApp({ storage, localMcp: true });
  onTestFinished(() => app.close());
  const owner = 'owner';
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const docs = new Documents(storage.documents);
  const agents = new Agents(storage.agents);
  const root = docs.write(owner, null, { title: 'Atlas', requestId: randomUUID(), baseVersion: 0 });
  const add = (title: string, markdown = '') => docs.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, title, markdown, parentId: root.id,
  });
  const reader = agents.create(owner, { name: 'Reader', rootId: root.id });
  const writer = agents.create(owner, { name: 'Writer', rootId: root.id, access: 'write' });
  const target = add('私有文档', '私有正文');
  const route = '#doc/' + target.id;
  const hidden = new Set<string>();
  function hide(agent = reader, setting: 'none' | 'inherit' = 'none') {
    const { baseVersion, treeVersion } = docs.tree.permissions(owner, target.id);
    docs.tree.apply(owner, target.id, 'permissions', {
      requestId: randomUUID(), agentId: agent.connection.id, setting, baseVersion, treeVersion,
    });
    if (setting === 'none') hidden.add(agent.connection.id);
    else hidden.delete(agent.connection.id);
  }
  async function call<T = unknown>(name: string, args: object, agent = reader): Promise<T> {
    const response = await app.inject({
      method: 'POST', url: '/mcp', remoteAddress: '127.0.0.1',
      headers: {
        host: '127.0.0.1:8787', accept: 'application/json, text/event-stream',
        authorization: 'Bearer ' + agent.apiKey,
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body.includes(agent.apiKey)).toBe(false);
    // Check both MCP text and structured output, not only the field used by this client.
    if (hidden.has(agent.connection.id)) expect(response.body, name).not.toContain(target.id);
    const message = JSON.parse(response.body.match(/^data: (.+)$/m)?.[1] ?? response.body) as {
      result?: { structuredContent?: T };
    };
    if (message.result?.structuredContent === undefined) throw new Error('Missing structured output for ' + name);
    return message.result.structuredContent;
  }
  return { call, hide, owner, docs, root, reader, writer, target, route, add };
}

test('a route copied into an automatic title cannot reveal a newly hidden document through reading, listing or search', async () => {
  const { call, hide, owner, docs, root, writer, target, route } = fixture();
  const body = '[资料说明](' + route + ')\n\n正文';
  const input = { request_id: 'automatic', parent_id: root.id, body };
  const created = await call<{ documentId: string }>('prism_create_document', input, writer);
  const document_id = created.documentId;
  const original = docs.read(owner, document_id);
  expect(original.markdown).toBe(body);
  hide();
  expect(await call(read, { document_id })).toMatchObject({
    title: expect.stringContaining('资料说明'), body: expect.stringContaining('资料说明'),
  });
  expect(await call('prism_list_children', { document_id: root.id })).toMatchObject({
    items: [{ documentId: document_id, title: expect.stringContaining('资料说明') }],
  });
  expect(await call('prism_search_documents', { query: target.id })).toEqual({ items: [], nextCursor: null });
  expect(await call('prism_search_documents', { query: '资料说明' })).toMatchObject({
    items: [{ documentId: document_id, snippet: expect.stringContaining('资料说明') }],
  });
  expect(await call('prism_create_document', input, writer)).toEqual(created);
  expect(docs.read(owner, document_id)).toEqual(original);
  expect(await call(read, { document_id }, writer)).toMatchObject({ body });
});

test('anchor labels, link previews and backlink titles use the reader’s current visibility', async () => {
  const { call, hide, owner, docs, route, add } = fixture();
  const article = add('报告 ' + route, '## 摘要 ' + route + '\n\n段落 ' + route);
  const heading = docs.references(owner, article.id).anchors[0]!;
  const from = add('清单 ' + route, '[查看](#doc/' + article.id + '/anchors/' + heading.id + ')');
  const original = docs.references(owner, from.id);
  expect(original.links[0]?.anchorLabel).toContain(route);
  hide();
  expect(await call(references, { document_id: article.id, kind: 'anchors' })).toMatchObject({
    items: [{ label: expect.stringContaining('摘要') }, { label: expect.stringContaining('段落') }],
  });
  expect(await call(references, { document_id: from.id, kind: 'links' })).toMatchObject({
    items: [{ documentId: article.id, title: expect.stringContaining('报告'), anchorLabel: expect.stringContaining('摘要') }],
  });
  expect(await call(references, { document_id: article.id, kind: 'backlinks' })).toMatchObject({
    items: [{ documentId: from.id, title: expect.stringContaining('清单') }],
  });
  expect(docs.references(owner, from.id)).toEqual(original);
  expect(docs.read(owner, article.id)).toEqual(article);
});

test('sharing a template and document properties does not expose hidden routes in their fields', async () => {
  const { call, hide, owner, docs, root, reader, route } = fixture();
  const template = docs.templates.write(owner, null, {
    requestId: 'shared', baseVersion: 0, name: '模板 ' + route, description: '描述 ' + route,
    fields: ['字段 ' + route], markdown: '[指引](' + route + ')', agentIds: [reader.connection.id],
  });
  const page = docs.write(owner, null, {
    requestId: 'page', baseVersion: 0, title: '笔记', parentId: root.id, tags: ['标签 ' + route],
    properties: [{ name: '名称 ' + route, state: 'value', value: '取值 ' + route }],
  });
  hide();
  expect(await call('prism_list_templates', {})).toMatchObject({
    items: [{ templateId: template.id, name: expect.stringContaining('模板'), description: expect.stringContaining('描述') }],
  });
  expect(await call('prism_get_template', { template_id: template.id })).toMatchObject({
    name: expect.stringContaining('模板'), description: expect.stringContaining('描述'),
    fields: [expect.stringContaining('字段')], body: expect.stringContaining('指引'),
  });
  expect(await call(read, { document_id: page.id })).toMatchObject({
    tags: [expect.stringContaining('标签')],
    properties: [{ name: expect.stringContaining('名称'), state: 'value', value: expect.stringContaining('取值') }],
  });
  expect(docs.templates.get(owner, template.id)).toEqual(template);
  expect(docs.read(owner, page.id)).toEqual(page);
});

test('MCP metadata round trips keep hidden routes in their own fields and preserve the original request receipt', async () => {
  const { call, hide, owner, docs, root, writer, route } = fixture();
  const evidence = docs.sources.write(owner, null, { requestId: 'private', baseVersion: 0, title: 'Private', text: 'Notes' });
  const source = '#source/' + evidence.id + '/snapshots/1';
  const page = docs.write(owner, null, {
    requestId: 'page', baseVersion: 0, parentId: root.id, title: 'Report ' + route, tags: ['read ' + source],
    properties: [{ name: 'see ' + route, state: 'value', value: source }, { name: 'stage', state: 'unset' }],
  });
  hide(writer);
  const document_id = page.id;
  const view = await call<{ title: string; tags: string[]; properties: Property[] }>(read, { document_id }, writer);
  expect(view).toMatchObject({ title: 'Report #unavailable', tags: ['read #unavailable'],
    properties: [{ name: 'see #unavailable', value: '#unavailable' }, { name: 'stage' }] });
  const stage = { name: 'stage', state: 'value', value: 'done' };
  const changes = { title: view.title, tags: ['reviewed', ...view.tags], properties: [stage, view.properties[0]] };
  const args = { request_id: 'edit', document_id, base_revision: 1, changes };
  const write = (input: object) => call('prism_update_document', input, writer);
  const receipt = await write(args);
  expect(receipt).toMatchObject({ state: 'accepted', revision: 2 });
  expect(docs.read(owner, document_id)).toMatchObject({
    title: page.title, tags: ['reviewed', ...page.tags!], properties: [stage, page.properties![0]],
  });
  hide(writer, 'inherit');
  expect(await write(args)).toEqual(receipt);
  expect(await write({ ...args, changes: { title: page.title } })).toEqual({ code: 'request_conflict' });
  expect(await write({ ...args, request_id: 'stale', base_revision: 2 })).toEqual({ code: 'unavailable' });
  expect(await write({ ...args, request_id: 'fresh', base_revision: 2, changes: { title: 'Revised', tags: [] } }))
    .toMatchObject({ state: 'accepted', revision: 3 });
});

test('literal unavailable text remains editable next to visible document links in metadata and snapshots', async () => {
  const { call, docs, root, owner, writer, route } = fixture();
  const value = (name: string, value: string): Property => ({ name, state: 'value', value });
  const label = '#unavailable-on-linux';
  const page = docs.write(owner, null, {
    requestId: 'page', baseVersion: 0, parentId: root.id, title: 'Report ' + route,
    tags: [route, '#unavailable'], properties: [value(route, route), value('Status', 'literal #unavailable')],
  });
  const changes = {
    title: page.title + ' ' + label, tags: [route, '#unavailable', label],
    properties: [value(route, route), value('Status', 'edited #unavailable'), value(label, 'Issue ' + label)],
  };
  const input = { document_id: page.id, request_id: 'edit', base_revision: 1, changes };
  const receipt = await call('prism_update_document', input, writer);
  expect(receipt).toMatchObject({ state: 'accepted', revision: 2 });
  expect(await call('prism_update_document', input, writer)).toEqual(receipt);
  expect(docs.read(owner, page.id)).toMatchObject(changes);
  const source = docs.sources.write(owner, null, {
    requestId: 'source', baseVersion: 0, title: 'Reference', text: route, documentId: root.id, documentVersion: 1,
  });
  const text = route + ' · Issue ' + label;
  expect(await call('prism_append_source', {
    request_id: 'append', source_id: source.id, base_version: 1, title: 'Reference', text,
  }, writer)).toMatchObject({ version: 2, duplicate: false });
  expect(docs.sources.read(owner, source.id).text).toBe(text);
});

test('visible links sharing the same literal suffix can be echoed or retargeted without becoming masks', async () => {
  const { call, docs, root, owner, writer, route } = fixture();
  const first = route + ' #unavailable-on-linux';
  const second = '#doc/' + root.id + ' #unavailable-on-linux';
  const tags = [first, second];
  const properties = tags.map(name => ({ name, state: 'value', value: first }));
  const page = docs.write(owner, null, {
    requestId: 'page', baseVersion: 0, parentId: root.id, title: first, tags, properties,
  });
  const changes = { title: second, tags, properties: properties.map(item => ({ ...item, value: second })) };
  expect(await call('prism_update_document', {
    document_id: page.id, request_id: 'edit', base_revision: 1, changes,
  }, writer)).toMatchObject({ state: 'accepted', revision: 2 });
  expect(docs.read(owner, page.id)).toMatchObject(changes);
  const source = docs.sources.write(owner, null, {
    requestId: 'source', baseVersion: 0, documentId: root.id, documentVersion: 1, title: first, text: first,
  });
  expect(await call('prism_append_source', {
    request_id: 'append', source_id: source.id, base_version: 1, title: second, text: second,
  }, writer)).toMatchObject({ version: 2, duplicate: false });
  expect(docs.sources.read(owner, source.id)).toMatchObject({ title: second, text: second });
});

test('editing a stale mask or renaming its property cannot overwrite a route after access is restored', async () => {
  const { call, hide, owner, docs, root, writer, route } = fixture();
  const title = 'Issue ' + route;
  const page = docs.write(owner, null, {
    requestId: 'page', parentId: root.id, baseVersion: 0, title, tags: [title],
    properties: [{ name: 'ref', state: 'value', value: title }],
  });
  hide(writer);
  const view = await call<{ title: string }>(read, { document_id: page.id }, writer);
  expect(view.title).toBe('Issue #unavailable');
  hide(writer, 'inherit');
  const edited = view.title + ' edited';
  for (const changes of [
    { title: edited }, { tags: [edited] }, { properties: [{ name: 'renamed', state: 'value', value: view.title }] },
  ]) {
    expect(await call('prism_update_document', {
      document_id: page.id, request_id: randomUUID(), base_revision: 1, changes,
    }, writer)).toEqual({ code: 'unavailable' });
  }
  expect(docs.read(owner, page.id)).toEqual(page);
});

test('a masked reference does not prohibit unrelated literal text or transfer its original to another field', async () => {
  const { call, hide, docs, root, owner, writer, route } = fixture();
  const page = docs.write(owner, null, {
    requestId: 'page', baseVersion: 0, parentId: root.id, title: 'Report', tags: ['link ' + route],
    properties: [{ name: 'ref', state: 'value', value: route }, { name: 'status', state: 'unset' }],
  });
  hide(writer);
  const literal = 'Issue #unavailable-on-linux';
  const changes = {
    tags: ['link #unavailable', literal],
    properties: [{ name: 'ref', state: 'value', value: '#unavailable' }, { name: 'status', state: 'value', value: literal }],
  };
  expect(await call('prism_update_document', {
    request_id: 'edit', document_id: page.id, base_revision: 1, changes,
  }, writer)).toMatchObject({ state: 'accepted', revision: 2 });
  expect(docs.read(owner, page.id)).toMatchObject({
    tags: ['link ' + route, literal], properties: [page.properties![0], changes.properties[1]],
  });
  expect(await call(read, { document_id: page.id }, writer)).toMatchObject(changes);
});

test('ambiguous or edited masks cannot replace a document field or move its raw value to another property', async () => {
  const { call, hide, owner, docs, root, writer, route } = fixture();
  const page = docs.write(owner, null, {
    requestId: 'page', baseVersion: 0, parentId: root.id, title: 'Report ' + route, tags: [route, '#unavailable'],
    properties: [{ name: 'ref', state: 'value', value: route }, { name: route, state: 'unset' },
      { name: '#unavailable', state: 'unset' }],
  });
  hide(writer);
  for (const changes of [
    { title: 'Edited #unavailable' }, { tags: ['#unavailable'] },
    { properties: [{ name: '#unavailable', state: 'value', value: 'guess' }] },
    { properties: [{ name: 'different', state: 'value', value: '#unavailable' }] },
  ]) {
    expect(await call('prism_update_document', {
      request_id: 'edit', document_id: page.id, base_revision: 1, changes,
    }, writer)).toEqual({ code: 'unavailable' });
  }
  expect(docs.read(owner, page.id)).toEqual(page);
});

test('two fully visible keys can round trip but a mask shared across grants cannot identify either one', async () => {
  const { call, hide, owner, docs, root, writer, route, add } = fixture();
  const other = add('Another');
  const tags = [route, '#doc/' + other.id];
  const properties = tags.map((name, index) => ({ name, state: 'value', value: 'text ' + index }));
  const page = docs.write(owner, null, {
    requestId: 'page', baseVersion: 0, parentId: root.id, title: 'Literal #unavailable', tags, properties,
  });
  const edit = (changes: object) => call('prism_update_document', {
    request_id: 'edit', document_id: page.id, base_revision: 1, changes,
  }, writer);
  hide(writer);
  expect(await edit({ tags })).toEqual({ code: 'unavailable' });
  const mask = '#unavailable';
  const { treeVersion, baseVersion } = docs.tree.permissions(owner, other.id);
  docs.tree.apply(owner, other.id, 'permissions', {
    requestId: randomUUID(), treeVersion, baseVersion, agentId: writer.connection.id, setting: 'none',
  });
  hide(writer, 'inherit');
  expect(await edit({ tags: [mask] })).toEqual({ code: 'unavailable' });
  expect(await edit({ properties: [{ name: mask, state: 'value', value: 'text 0' }] })).toEqual({ code: 'unavailable' });
  docs.tree.apply(owner, other.id, 'permissions', {
    requestId: randomUUID(), treeVersion: docs.tree.permissions(owner, other.id).treeVersion,
    baseVersion, agentId: writer.connection.id, setting: 'inherit',
  });
  const changes = { tags, properties, title: 'Updated #unavailable' };
  expect(await edit(changes)).toMatchObject({ state: 'accepted', revision: 2 });
  expect(docs.read(owner, page.id)).toMatchObject(changes);
});

test('MCP snapshot edits preserve each masked field before checking for duplicates or computing identity', async () => {
  const { call, hide, owner, docs, root, writer, route } = fixture();
  const original = {
    title: 'Report ' + route, text: 'Evidence ' + route, published: 'Published ' + route,
    url: 'https://example.invalid/' + route, author: 'Author ' + route,
  };
  const { id: source_id } = docs.sources.write(owner, null, {
    requestId: 'source', baseVersion: 0, documentId: root.id, documentVersion: 1, ...original,
  });
  hide(writer);
  const { title, text, published, url, author } = await call<SourceContent>('prism_read_source', { source_id }, writer);
  const input = { source_id, base_version: 1, title, text, published, url, author };
  const append = (data: object) => call('prism_append_source', { ...input, ...data }, writer);
  expect(await append({ request_id: 'old', ...original })).toEqual({ code: 'unavailable' });
  expect(await append({ request_id: 'same' })).toEqual({ id: source_id, version: 1, duplicate: true });
  expect(await append({ request_id: 'edit', text: text + ' edited' })).toEqual({ code: 'unavailable' });
  const change = { request_id: 'edit', title: 'Revised' };
  const receipt = await append(change);
  expect(receipt).toEqual({ id: source_id, version: 2, duplicate: false });
  expect(docs.sources.read(owner, source_id)).toMatchObject({ ...original, title: 'Revised' });
  hide(writer, 'inherit');
  expect(await append(change)).toEqual(receipt);
  expect(await append({ request_id: 'stale', base_version: 2 })).toEqual({ code: 'unavailable' });
  expect(docs.sources.read(owner, source_id).version).toBe(2);
});

test('changing target access invalidates projected text and link offsets even without a source edit', async () => {
  const { call, hide, owner, docs, route, target, add } = fixture();
  const visible = add('可见项');
  const firstLink = '[第一项](' + route + ')';
  const secondLink = '[第二项](#doc/' + visible.id + ')';
  const source = add('来源', firstLink + ' ' + secondLink + '\n\n' + '正文'.repeat(80));
  const document_id = source.id;
  const text = await call<Cursor>(read, { document_id, max_chars: firstLink.length });
  const links = await call<Cursor>(references, { document_id, kind: 'links', limit: 1 });
  expect(text.nextCursor).toBeTruthy();
  expect(links.nextCursor).toBeTruthy();
  const continueRead = () => call(read, { document_id, cursor: text.nextCursor });
  const continueLinks = () => call(references, { document_id, kind: 'links', cursor: links.nextCursor });
  expect(await continueRead()).toMatchObject({ body: expect.stringContaining(secondLink) });
  expect(await continueLinks()).toMatchObject({ items: [{ documentId: visible.id }] });
  hide();
  expect(await continueRead()).toEqual(changed);
  expect(await continueLinks()).toEqual(changed);
  expect(await call(read, { document_id })).toMatchObject({ revision: 1, body: expect.stringContaining(secondLink) });
  expect(await call(references, { document_id, kind: 'links' })).toMatchObject({ items: [{ documentId: visible.id }] });
  expect(docs.read(owner, document_id).markdown).toContain(target.id);

  docs.write(owner, document_id, { requestId: 'rename', baseVersion: 1, title: '新版' });
  for (const next of [continueRead, continueLinks]) {
    expect(await next()).toMatchObject({ code: 'revision_conflict', documentId: document_id, currentRevision: 2 });
  }
});

test('a backlink cursor expires when a linking page changes independently of the target', async () => {
  const { call, owner, docs, add } = fixture();
  const destination = add('引用目标');
  const document_id = destination.id;
  const link = '[引用](#doc/' + document_id + ')';
  const a = add('来源甲', link);
  const b = add('来源乙', link);
  const request = { document_id, kind: 'backlinks', limit: 1 };
  const page = await call<Cursor>(references, request);
  expect(page).toMatchObject({ items: [{ documentId: a.id }] });
  expect(page.nextCursor).toBeTruthy();
  docs.write(owner, a.id, { requestId: 'remove', baseVersion: 1, markdown: '不再引用' });
  expect(await call(references, { ...request, cursor: page.nextCursor })).toEqual(changed);
  expect(await call(references, request)).toMatchObject({
    revision: 1, items: [{ documentId: b.id }], nextCursor: null,
  });
});
