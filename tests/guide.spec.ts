import { expect, test } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../apps/server/dist/app.js';
import { openStorage } from '../packages/database/dist/index.js';

let directory: string;
let app: ReturnType<typeof buildApp>;
let url: string;

test.beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'prism-web-'));
  app = buildApp({ storage: openStorage(directory), webRoot: resolve('apps/web/dist') });
  url = await app.listen({ host: '127.0.0.1', port: 0 });
});

test.afterAll(async () => {
  await app?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

test('reads the built guide and retains language and theme', async ({ page }) => {
  await page.goto(url);
  await expect(page.getByRole('status')).toContainText('服务已就绪');
  await page.getByRole('navigation').getByText('文档与资料').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('文档与资料');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveClass('dark');
  await page.getByLabel('浅色').click();
  await page.getByLabel('语言').selectOption('en');
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Documents and sources');
  await expect(page.locator('html')).not.toHaveClass('dark');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.setViewportSize({ width: 360, height: 800 });
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
});

test('recovers when readiness fails', async ({ page }) => {
  await page.route('**/health', route => route.abort(), { times: 1 });
  await page.goto(url);
  await expect(page.getByRole('status')).toHaveText('无法连接服务');
  await page.getByLabel('重新检查服务').click();
  await expect(page.getByRole('status')).toContainText('服务已就绪');
});
