import { expect, test as base, type APIRequestContext, type Browser } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Client = <T = unknown>(name: string, args: object, failed?: boolean) => Promise<T>;
type Library = {
  origin: string; root: string; author: Client; reader: Client; editor: Client; outside: Client;
};
type Version = { documentId: string; revision: number; url: string };
type Snapshot = { id: string; version: number; currentVersion: number; url: string; snapshotUrl: string; text: string };

function connect(request: APIRequestContext, origin: string, token: string): Client {
  return async <T,>(name: string, args: object, failed = false) => {
    const response = await request.post(origin + '/mcp', {
      headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream' },
      maxRedirects: 0,
      data: { id: randomUUID(), jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } },
    });
    expect(response.status()).toBe(200);
    const body = await response.text();
    expect(body.includes(token)).toBe(false);
    const reply = JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body) as {
      result?: { isError: boolean; structuredContent: T };
    };
    if (!reply.result) throw new Error('Expected an MCP tool response');
    expect(reply.result.isError).toBe(failed);
    return reply.result.structuredContent;
  };
}

const test = base.extend<{ library: Library }>({
  library: async ({ context, request }, use) => {
    const storage = openMemoryStorage();
    const app = buildApp({ storage, localMcp: true, webRoot: resolve('apps/web/dist') });
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const auth = new OwnerAuth(storage.auth);
      const session = await auth.authenticate('setup', {
        username: 'tester', password: randomUUID(), code: auth.issueCode('setup'),
      });
      if (typeof session === 'string') throw new Error('Owner setup failed');
      await context.addCookies([{ name: 'prism_agent_test_session', value: session.token, url: origin }]);
      const owner = storage.auth.owner()!.id;
      const docs = new Documents(storage.documents);
      const agents = new Agents(storage.agents);
      const project = () => docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title: 'Atlas' }).id;
      const root = project();
      const issue = (name: string, access: string, rootId = root) => agents.create(owner, { name, access, rootId });
      const a = issue('记录员 A', 'create');
      const b = issue('读者 B', 'read');
      const c = issue('修订者 C', 'write');
      const other = issue('其他项目', 'read', project());
      docs.skills.write(owner, null, {
        requestId: randomUUID(), baseVersion: 0, action: 'publish', name: '项目核对', description: '按项目复核',
        body: '查重，回读实际写入版本，引用对应链接。', parentId: root, agentIds: [a.connection.id, b.connection.id],
      });
      await use({
        origin, root, author: connect(request, origin, a.apiKey), reader: connect(request, origin, b.apiKey),
        editor: connect(request, origin, c.apiKey), outside: connect(request, origin, other.apiKey),
      });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

async function requiresLogin(browser: Browser, address: string, api: string, privateText: string) {
  const visitor = await browser.newContext({ locale: 'zh-CN' });
  try {
    const page = await visitor.newPage();
    await page.goto(address);
    await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
    await expect(page.locator('body')).not.toContainText(privateText);
    expect((await visitor.request.get(api)).status()).toBe(401);
  } finally {
    await visitor.close();
  }
}

test('the Atlas walkthrough distinguishes an empty project, the first agent note and the full demo', async ({ page, library }) => {
  const { origin, root, author, reader } = library;
  const example = readFileSync('docs/DEPLOY-VERIFY.md', 'utf8').match(/标题为“([^”]+)”，正文为“([^”]+)”/);
  const demo = readFileSync('README.md', 'utf8').match(/^ +> (只重建前端[^\r\n]+)/m)?.[1];
  const title = example?.[1];
  const body = example?.[2];
  if (!title || !body || !demo) throw new Error('Missing Atlas walkthrough text');
  const project = { document_id: root };
  expect(await author('prism_list_roots', {})).toMatchObject({
    items: [{ documentId: root, title: 'Atlas', actions: expect.arrayContaining(['createChild']) }],
  });
  expect(await author('prism_list_children', project)).toMatchObject({ items: [] });
  const search = (query: string) => reader('prism_search', { root_id: root, query, strict: true });
  expect(await search('运行时')).toMatchObject({ total: 0 });
  const created = await author<Version>('prism_create_document', { request_id: randomUUID(), parent_id: root, title, body });
  expect(await author('prism_list_children', project)).toMatchObject({ items: [{ documentId: created.documentId, title }] });
  expect(await search('运行时')).toMatchObject({ total: 1, items: [{ id: created.documentId, version: 1 }] });
  expect(await search('升级安装')).toMatchObject({ total: 0 });
  expect(await reader('prism_read_document', { document_id: created.documentId, revision: 1 }))
    .toMatchObject({ url: created.url, body });
  await page.goto(created.url);
  await expect(page.locator('article .markdown')).toContainText(body);

  await page.goto(origin + '/#doc/' + root);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
  await page.getByLabel('文档正文').fill(demo);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.locator('article .markdown')).toContainText(demo);
  expect(await search('重建 离线')).toMatchObject({ total: 1, items: [{ id: root, version: 2 }] });
  expect(await reader('prism_read_document', project)).toMatchObject({ body: demo });
});

test('MCP receipts pin the actual revisions and paragraph while the owner corrects the document in Web', async ({ page, browser, library }) => {
  const { origin, root, author, reader, editor, outside } = library;
  const rules = await author<{ items: { skillId: string; version: number }[] }>('prism_list_skills', {});
  const { skillId, version } = rules.items[0]!;
  const args = { skill_id: skillId, version };
  const guide = await author<{ parentId: string }>('prism_get_skill', args);
  expect(guide.parentId).toBe(root);
  expect(await reader('prism_get_skill', args)).toEqual(guide);
  expect(await outside('prism_get_skill', args, true)).toEqual({ code: 'unavailable' });
  const query = { query: '离线启动', root_id: guide.parentId };
  expect(await author('prism_search', query)).toMatchObject({ total: 0 });
  const initial = '首次离线启动成功。';
  const create = { request_id: randomUUID(), parent_id: root, title: '项目复盘', body: '## 验证范围\n\n' + initial };
  const first = await author<Version>('prism_create_document', create);
  const id = first.documentId;
  const address = origin + '/#doc/' + id;
  expect(first).toMatchObject({ revision: 1, url: address + '/revisions/1' });
  const body = page.locator('article .markdown');
  await page.goto(first.url);
  await expect(body).toContainText(initial);
  await expect(page.getByText(/Agent · 记录员 A/).first()).toBeVisible();
  const read = { document_id: id };
  expect(await author('prism_read_document', { ...read, revision: 1 })).toMatchObject({ url: first.url, body: create.body });
  const refs = await reader<{ items: { kind: string; anchorId: string }[] }>(
    'prism_list_references', { ...read, kind: 'anchors' });
  const anchor = refs.items.find(item => item.kind === 'paragraph')!.anchorId;
  const pinned = await reader<Version>('prism_read_document', { ...read, revision: 1, anchor_id: anchor });
  expect(pinned).toMatchObject({ url: first.url + '/anchors/' + anchor, body: initial });
  const edit = { request_id: randomUUID(), ...read, base_revision: 1,
    changes: { body: { op: 'append', text: '\n\n升级安装也已通过。' } } };
  const second = await editor<Version>('prism_update_document', edit);
  expect(second).toMatchObject({ revision: 2, url: address + '/revisions/2' });
  const hit = await reader<{ items: { version: number }[] }>('prism_search', query);
  expect(hit).toMatchObject({ total: 1, items: [{ id, version: 2 }] });
  await page.goto(second.url);
  await expect(body).toContainText('升级安装也已通过。');
  await page.getByRole('link', { name: '返回当前文档' }).click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
  const correction = '仅在测试机 A 验证首次离线启动。升级安装未验证。';
  await page.getByLabel('文档正文').fill(correction);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(body).toContainText(correction);
  const stale = { ...read, revision: hit.items[0]!.version };
  expect(await reader('prism_read_document', stale, true)).toEqual({ code: 'revision_conflict', documentId: id, currentRevision: 3 });
  expect(await reader('prism_read_document', { ...read, revision: 1, anchor_id: anchor }, true))
    .toEqual({ code: 'revision_conflict', documentId: id, currentRevision: 3 });
  expect(await outside('prism_read_document', stale, true)).toEqual({ code: 'unavailable' });
  const current = await reader<Version>('prism_read_document', { ...read, revision: 3 });
  expect(current).toMatchObject({ revision: 3, url: address + '/revisions/3', body: correction });
  expect(await author('prism_create_document', create)).toEqual(first);
  expect(await editor('prism_update_document', edit)).toEqual(second);
  await page.goto(pinned.url);
  const mark = body.locator('mark[data-prism-anchor]');
  await expect(mark).toHaveAttribute('data-prism-anchor', anchor);
  await expect(mark).toHaveText(initial);
  await expect(body).not.toContainText('升级安装');
  const latest = page.getByRole('link', { name: '已有新版，查看第 3 版' });
  await expect(latest).toHaveAttribute('href', '#doc/' + id);
  await page.goto(second.url);
  await expect(body).toContainText('升级安装也已通过。');
  await expect(body).not.toContainText(correction);
  await latest.click();
  await expect(body).toContainText(correction);
  await page.goto(current.url);
  await expect(page.getByRole('link', { name: '返回当前文档' })).toBeVisible();
  await expect(body).toContainText(correction);
  await requiresLogin(browser, pinned.url, origin + '/api/v1/documents/' + id + '/revisions/1', initial);
});

test('MCP snapshot links preserve the external source URL and open the authorized historical text', async ({ page, browser, library }) => {
  const { origin, root, author, reader, editor, outside } = library;
  const url = 'https://example.invalid/report#p12';
  const text = '初测通过，尚未复核。';
  const collected = await author<{ id: string }>('prism_collect_source', {
    request_id: randomUUID(), document_id: root, document_version: 1, title: '现场记录', url, text,
  });
  const source = { source_id: collected.id };
  const address = origin + '/#source/' + collected.id + '/snapshots/';
  const first = await reader<Snapshot>('prism_read_source', source);
  expect(first).toMatchObject({ version: 1, url, snapshotUrl: address + '1', text });
  const updated = '复核后发现测试机型号不符。';
  await editor('prism_append_source', { request_id: randomUUID(), ...source, base_version: 1,
    title: '现场记录更正', url, text: updated });
  expect(await reader('prism_read_source', { ...source, snapshot: 1 })).toMatchObject({
    version: 1, currentVersion: 2, text, url, snapshotUrl: first.snapshotUrl,
  });
  expect(await reader('prism_read_source', source)).toMatchObject({ version: 2, text: updated, url, snapshotUrl: address + '2' });
  expect(await outside('prism_read_source', { ...source, snapshot: 1 }, true)).toEqual({ code: 'unavailable' });
  await page.route('https://example.invalid/**', request => request.abort());
  await page.goto(first.snapshotUrl);
  await expect(page.getByText('固定快照 · 第 1 份')).toBeVisible();
  await expect(page.getByText(text, { exact: true })).toBeVisible();
  await page.getByRole('link', { name: '查看最新快照（第 2 份）' }).click();
  await expect(page.getByText(updated, { exact: true })).toBeVisible();
  await expect(page.getByText(text, { exact: true })).toHaveCount(0);
  await requiresLogin(browser, first.snapshotUrl, origin + '/api/v1/sources/' + collected.id + '?version=1', text);
});
