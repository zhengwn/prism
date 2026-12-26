import { randomUUID } from 'node:crypto';
import { expect, onTestFinished, test } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { Agents, Documents } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const read = 'prism_read_document';
const references = 'prism_list_references';
const changed = { code: 'cursor_changed' };
type Cursor = { nextCursor: string };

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
  let hidden = false;
  function hide() {
    const { baseVersion, treeVersion } = docs.tree.permissions(owner, target.id);
    docs.tree.apply(owner, target.id, 'permissions', {
      requestId: randomUUID(), agentId: reader.connection.id, setting: 'none', baseVersion, treeVersion,
    });
    hidden = true;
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
    if (hidden && agent === reader) expect(response.body, name).not.toContain(target.id);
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
