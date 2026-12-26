import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, test as base } from '@playwright/test';
import { buildApp } from '../../apps/server/dist/app.js';
import type { ExportStatus } from '../../packages/contracts/dist/index.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Library = { url: string; apiKey: string; state: ExportStatus };
const test = base.extend<{ library: Library; enabled: boolean }>({
  enabled: [true, { option: true }],
  library: async ({ context, enabled }, use) => {
    const storage = openMemoryStorage();
    const state: ExportStatus = { state: 'pending', generation: 8, completedGeneration: null, completedAt: null, files: 0 };
    const app = buildApp({ storage, webRoot: resolve('apps/web/dist'), localMcp: true,
      ...(enabled && { exportStatus: () => state }) });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const auth = new OwnerAuth(storage.auth);
      const session = await auth.authenticate('setup', {
        code: auth.issueCode('setup'), username: 'tester', password: randomUUID(),
      });
      if (typeof session === 'string') throw new Error('Fixture setup failed');
      await context.addCookies([{ name: 'prism_agent_test_session', value: session.token, url }]);
      const owner = storage.auth.owner()!.id;
      const root = new Documents(storage.documents).write(owner, null, {
        requestId: randomUUID(), baseVersion: 0, title: '项目复盘',
      });
      const { apiKey } = new Agents(storage.agents).create(owner, { name: 'Writer', access: 'write', rootId: root.id });
      await use({ url, apiKey, state });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

const route = '/api/v1/exports';

test.describe('default configuration', () => {
  test.use({ enabled: false });
  test('the sidebar has no controls or warning for disabled export', async ({ page, library }) => {
    const reply = page.waitForResponse(library.url + route);
    await page.goto(library.url);
    expect((await (await reply).json()).state).toBe('disabled');
    await expect(page.getByRole('button', { name: '退出登录' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Markdown 导出' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: '刷新导出状态' })).toHaveCount(0);
  });
});

test('the owner sees automatic progress and can refresh a read-only status without losing the current page', async ({ page, library }) => {
  const { state, url } = library;
  const methods: string[] = [];
  page.on('request', request => { if (request.url() === url + route) methods.push(request.method()); });
  await page.goto(url + '/#search');
  const panel = page.getByRole('region', { name: 'Markdown 导出' });
  await expect(panel).toContainText('等待导出');
  await expect(panel).toContainText('目标版本 8');
  await expect(panel).toContainText('尚未完成首次导出');
  state.state = 'running';
  await expect(panel).toContainText('正在导出', { timeout: 8000 });
  state.completedGeneration = 8;
  state.completedAt = Date.now();
  state.files = 17;
  state.state = 'current';
  await panel.getByRole('button', { name: '刷新导出状态' }).click();
  await expect(panel).toContainText('已是最新');
  await expect(panel).toContainText('已导出版本 8 · 17 个文件');
  await expect(panel.locator('time')).toHaveAttribute('datetime', new Date(state.completedAt).toISOString());
  await expect(panel.locator('input, a, select, textarea')).toHaveCount(0);
  await expect(panel.getByRole('button')).toHaveCount(1);
  await expect(page).toHaveURL(url + '/#search');
  expect(methods.length).toBeGreaterThanOrEqual(3);
  expect(methods.every(method => method === 'GET')).toBe(true);
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
});

test('conflicts and failures keep the last completed version, redact diagnostics and recover in either language', async ({ page, library }) => {
  const { state, url } = library;
  Object.assign(state, { state: 'conflict', completedGeneration: 5, completedAt: Date.now(), files: 12 });
  await page.setViewportSize({ width: 375, height: 760 });
  await page.goto(url);
  const panel = page.getByRole('region', { name: 'Markdown 导出' });
  await expect(panel).toContainText('检测到外部改动');
  await expect(panel).toContainText('目标版本 8');
  await expect(panel).toContainText('已导出版本 5 · 12 个文件');
  await expect(panel).toContainText('移到导出目录外');
  await expect(panel).toContainText('自动重试');
  await page.route('**' + route, request => request.fulfill({
    status: 503, json: { error: 'private diagnostic', path: '/private/secret/folder' },
  }), { times: 1 });
  await panel.getByRole('button', { name: '刷新导出状态' }).click();
  await expect(panel).toContainText('刷新失败');
  await expect(panel).not.toContainText(/private diagnostic|secret/);
  await page.getByRole('combobox', { name: '语言' }).selectOption('en');
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  const english = page.getByRole('region', { name: 'Markdown export' });
  await expect(english).toContainText('External changes');
  state.state = 'failed';
  await english.getByRole('button', { name: 'Refresh export status' }).click();
  await expect(english).toContainText('Export failed');
  await expect(english).toContainText('pnpm db:export');
  await expect(english).toContainText('retries automatically');
  await expect(english).not.toContainText('Refresh failed');
  expect(await english.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  state.state = 'current';
  state.completedGeneration = 8;
  await english.getByRole('button').click();
  await expect(english).toContainText('Up to date');
  await expect(english).not.toContainText('pnpm db:export');
});

test('anonymous requests and MCP credentials cannot read the status or change export settings', async ({ library, request, page }) => {
  const { url, apiKey } = library;
  expect((await request.get(url + route)).status()).toBe(401);
  const headers = { authorization: 'Bearer ' + apiKey };
  const denied = await request.get(url + route, { headers });
  expect(denied.status()).toBe(401);
  expect(await denied.text()).not.toContain('generation');
  const tools = await request.post(url + '/mcp', {
    headers: { ...headers, accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  });
  expect(tools.status()).toBe(200);
  const directory = await tools.text();
  expect(directory).toContain('prism_search');
  expect(directory).not.toContain('prism_export');
  const owner = await page.request.get(url + route);
  expect(owner.status()).toBe(200);
  expect(owner.headers()['cache-control']).toContain('no-store');
  expect(await owner.json()).toEqual(library.state);
  const write = await page.request.post(url + route, {
    headers: { origin: url, 'x-prism-request': 'web' }, data: { path: '/private/ignored' },
  });
  expect(write.status()).toBe(404);
});
