import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, test as base } from '@playwright/test';
import { buildApp } from '../../apps/server/dist/app.js';
import type { MaintenanceStatus } from '../../packages/contracts/dist/index.js';
import { OwnerAuth } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

const gib = 1024 ** 3;
const start = Date.UTC(2026, 1, 3, 4, 5, 6);
const snapshot = {
  name: 'prism-' + start + '-Ab12cd', createdAt: start, verifiedAt: start + 45_000,
  schema: 16, files: 3, bytes: 1234,
};
const endpoint = '/api/v1/maintenance';
type Library = { url: string; status: MaintenanceStatus };
const test = base.extend<{ library: Library; enabled: boolean }>({
  enabled: [true, { option: true }],
  library: async ({ context, enabled }, use) => {
    const storage = openMemoryStorage();
    const run = { intervalHours: 24, lastAttempt: start, lastSuccess: snapshot.verifiedAt, nextAt: start + 86_400_000, error: null };
    const status: MaintenanceStatus = {
      state: 'idle', task: null, latest: snapshot, backup: { ...run }, check: { ...run },
      inspection: { schema: 16, files: 5, bytes: gib },
      retention: { keep: 7, prune: false, count: 10, excess: 3, invalid: 0 },
      disk: { minimum: gib, data: { available: gib * 6, total: gib * 10, low: false },
        backup: { available: gib * 2, total: gib * 20, low: false } },
    };
    const app = buildApp({ storage, webRoot: resolve('apps/web/dist'), ...(enabled && { maintenanceStatus: () => status }) });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const auth = new OwnerAuth(storage.auth);
      const session = await auth.authenticate('setup', {
        username: 'tester', password: randomUUID(), code: auth.issueCode('setup'),
      });
      if (typeof session === 'string') throw new Error('Fixture setup failed');
      await context.addCookies([{ name: 'prism_test_session', value: session.token, url }]);
      await use({ url, status });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

test.describe('unconfigured instance', () => {
  test.use({ enabled: false });
  test('a temporary library has no automated tasks or invented recovery points', async ({ page, library }) => {
    await page.goto(library.url);
    await page.getByRole('link', { name: '备份与巡检' }).click();
    const view = page.getByRole('article');
    await expect(view.getByRole('heading', { level: 1 })).toHaveText('备份与巡检');
    await expect(view).toContainText('未启用定时任务');
    await expect(view).toContainText('PRISM_BACKUP_DIR');
    await expect(view.locator('time')).toHaveCount(0);
    await expect(view.getByRole('button')).toHaveCount(1);
  });
});

test('the owner sees the recovery point, test restore, retention preview and check results from a single read-only endpoint',
  async ({ page, library }) => {
    const { url, status } = library;
    status.state = 'running';
    status.task = 'rehearsal';
    const methods: string[] = [];
    page.on('request', request => { if (request.url() === url + endpoint) methods.push(request.method()); });
    await page.goto(url + '/#maintenance');
    const view = page.getByRole('article');
    await expect(view).toContainText('正在独立目录演练恢复');
    await expect(view).toContainText(snapshot.name);
    await expect(view.locator('time').first()).toHaveAttribute('datetime', new Date(start).toISOString());
    await expect(view.locator('time').nth(1)).toHaveAttribute('datetime', new Date(snapshot.verifiedAt).toISOString());
    await expect(view).toContainText('去重后共 5 个文件');
    await expect(view).toContainText('超出保留数量 3 份');
    await expect(view).toContainText('仅预览');
    await expect(view).toContainText('6 GiB');
    await expect(view).toContainText('20 GiB');
    status.state = 'idle';
    status.task = null;
    status.retention.prune = true;
    await expect(view).toContainText('已启用自动清理', { timeout: 8000 });
    await expect(view).not.toContainText('正在独立目录演练恢复');
    await expect(view.getByRole('button')).toHaveCount(1);
    await expect(view.locator('input, textarea, select')).toHaveCount(0);
    expect(methods.length).toBeGreaterThanOrEqual(2);
    expect(methods.every(method => method === 'GET')).toBe(true);
    await view.getByRole('link', { name: '查看附件存储和清理预览' }).click();
    await expect(page).toHaveURL(url + '/#storage');
  });

test('a failed run warns from the sidebar, keeps the last verified name and hides diagnostics on a narrow dark screen',
  async ({ page, library }) => {
    const { url, status } = library;
    status.state = 'failed';
    status.check.error = 'index';
    status.backup.error = 'rehearsal';
    status.disk.backup = { available: 1024, total: 20 * gib, low: true };
    status.retention.invalid = 1;
    await page.goto(url);
    const link = page.getByRole('link', { name: /备份与巡检/ });
    await expect(link).toContainText('需关注');
    await link.click();
    const view = page.getByRole('article');
    await expect(view).toContainText('恢复演练失败');
    await expect(view).toContainText('全文索引核验失败');
    await expect(view).toContainText('可用空间偏低');
    await expect(view).toContainText('已暂停清理');
    await expect(view).toContainText(snapshot.name);
    await page.setViewportSize({ width: 360, height: 760 });
    await page.getByLabel('语言').selectOption('en');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveClass('dark');
    await expect(view.getByRole('heading', { level: 1 })).toHaveText('Backups and checks');
    await expect(view).toContainText('Low disk space');
    expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
    await page.route(url + endpoint, route => route.fulfill({ json: {
      ...status, latest: { ...snapshot, name: '/private/path' }, error: 'private diagnostic',
    } }), { times: 1 });
    const refresh = view.getByRole('button', { name: 'Refresh status' });
    await refresh.click();
    await expect(view).toContainText('Refresh failed');
    await expect(view).not.toContainText('private');
    await expect(view).not.toContainText(snapshot.name);
    status.state = 'idle';
    status.disk.backup = null;
    status.retention.invalid = 0;
    status.latest = null;
    status.check.error = status.backup.error = null;
    await refresh.click();
    await expect(view).toContainText('No automatic backup has passed');
    await expect(view).not.toContainText(snapshot.name);
    await expect(view).not.toContainText('Refresh failed');
  });

test('the checks-only view handles a missing initial response and clears on session expiry', async ({ page, context, library }) => {
  const { status, url } = library;
  status.backup = { intervalHours: 0, lastAttempt: null, lastSuccess: null, nextAt: null, error: null };
  status.latest = null;
  status.disk.backup = null;
  await page.route(url + endpoint, route => route.fulfill({
    status: 503, json: { error: 'private diagnostic' },
  }), { times: 1 });
  await page.goto(url + '/#maintenance');
  const view = page.getByRole('article');
  await expect(view).toContainText('无法获取备份与巡检状态');
  await expect(view).not.toContainText('private');
  const refresh = view.getByRole('button', { name: '刷新状态' });
  await refresh.click();
  await expect(view).toContainText('未启用自动备份');
  await expect(view).toContainText('去重后共 5 个文件');
  await expect(view).not.toContainText('自动备份保留策略');
  await context.clearCookies();
  await refresh.click();
  await expect(page.getByRole('button', { name: '登录', exact: true })).toBeVisible();
  await expect(view).toHaveCount(0);
});

test('a paused inspection still explains why enabled retention cannot prune', async ({ page, library }) => {
  const { status, url } = library;
  status.state = 'failed';
  status.check = { ...status.check, intervalHours: 0, nextAt: null, error: 'index' };
  status.retention.prune = true;
  await page.goto(url + '/#maintenance');
  const article = page.getByRole('article');
  await expect(article).toContainText('上次巡检未通过，自动清理已暂停');
  await expect(article).toContainText('全文索引核验失败');
  await page.getByLabel('语言').selectOption('en');
  await expect(article).toContainText('Cleanup is paused');
});

test('the collapsed mobile menu leaves a visible route to a low disk warning', async ({ page, library }) => {
  const { status, url } = library;
  await page.setViewportSize({ width: 360, height: 760 });
  status.disk.data = { available: 1024, total: gib * 10, low: true };
  await page.goto(url);
  await expect(page.getByRole('button', { name: '展开导航' })).toHaveAttribute('aria-expanded', 'false');
  const warning = page.getByRole('link', { name: /备份与巡检.*需关注/ });
  await expect(warning).toBeVisible();
  await warning.click();
  await expect(page).toHaveURL(url + '/#maintenance');
  await expect(page.getByRole('article')).toContainText('可用空间偏低');
  await page.getByLabel('语言').selectOption('en');
  await page.goBack();
  await expect(page.getByRole('link', { name: /Backups and checks.*Review/ })).toBeVisible();
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
});

test('entering the status page waits for a fresh response before showing a recovery point', async ({ page, library }) => {
  const { status, url } = library;
  status.state = 'failed';
  status.check.error = 'index';
  await page.goto(url);
  const link = page.getByRole('link', { name: /备份与巡检/ });
  await expect(link).toContainText('需关注');
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  await page.route(url + endpoint, async route => {
    await waiting;
    await route.continue();
  }, { times: 1 });
  status.latest = null;
  const view = page.getByRole('article');
  try {
    await link.click();
    await expect(view.getByRole('heading', { level: 1 })).toHaveText('备份与巡检');
    await expect(view).not.toContainText(snapshot.name);
    await expect(view.getByRole('button', { name: '刷新状态' })).toBeDisabled();
  } finally {
    release();
  }
  await expect(view).toContainText('暂无通过恢复演练');
});

test('polling resumes after a transient 401 when the session is still valid', async ({ page, library }) => {
  const { url } = library;
  await page.clock.install();
  await page.route(url + endpoint, route => route.fulfill({ status: 401, json: {} }), { times: 1 });
  await page.goto(url + '/#maintenance');
  const view = page.getByRole('article');
  await expect(view).toContainText('无法获取备份与巡检状态');
  await page.clock.fastForward(31_000);
  await expect(view).toContainText(snapshot.name);
  await expect(view).not.toContainText('无法获取备份与巡检状态');
});
