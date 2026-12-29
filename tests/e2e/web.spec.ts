import { expect, test as base, type Page } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import type { OwnerSetup } from '../../packages/contracts/dist/index.js';
import { openStorage } from '../../packages/database/dist/index.js';

let directory: string;
let app: ReturnType<typeof buildApp>;
let url: string;
const test = base.extend<{ ownerSetup: OwnerSetup | undefined }>({ ownerSetup: [undefined, { option: true }] });

test.beforeEach(async ({ ownerSetup }) => {
  directory = mkdtempSync(join(tmpdir(), 'prism-web-'));
  app = buildApp({ storage: openStorage(directory), webRoot: resolve('apps/web/dist'), ...(ownerSetup && { ownerSetup }) });
  url = await app.listen({ host: '127.0.0.1', port: 0 });
});

test.afterEach(async ({ context }) => {
  // Close browser tabs and speculative connections before stopping the test server.
  await context.close();
  app?.server.closeAllConnections();
  await app?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
});

function issueCode(purpose: 'setup' | 'recover') {
  return execFileSync(process.execPath, ['apps/server/dist/owner.js', purpose], {
    env: { ...process.env, PRISM_SERVER_DATA_DIR: directory }, encoding: 'utf8',
  }).trim();
}

const password = randomBytes(24).toString('base64url');
const username = '测试账户';
const sourceMode = (page: Page) => page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();

async function createOwner(page: Page) {
  await page.goto(url);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('设置所有者账户');
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await page.getByLabel('一次性码').fill(issueCode('setup'));
  await page.getByLabel('用户名').fill(username);
  await page.getByLabel('新密码', { exact: true }).fill(password);
  await page.getByLabel('确认新密码').fill(password);
  await page.getByRole('button', { name: '创建账户并登录' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('我的知识库');
}

for (const ownerSetup of ['installer', 'ubuntu'] as const) test.describe('Docker installer (' + ownerSetup + ')', () => {
  test.use({ ownerSetup });

  test('accepts the terminal code directly and offers only installer commands for replacement and recovery', async ({ page }) => {
    await page.goto(url);
    await expect(page.getByText(/一键安装终端/)).toBeVisible();
    await expect(page.getByLabel('一次性码')).toBeVisible();
    await expect(page.locator('code')).toBeHidden();
    await expect(page.getByText(/Ubuntu|pnpm|Docker Compose|源码部署|容器终端/)).toHaveCount(0);
    await page.getByText('没收到设置码，或已过期？').click();
    await expect(page.locator('code')).toHaveText('sh prism.sh setup');
    await expect(page.getByText(/旧码会立即失效/)).toBeVisible();
    await page.setViewportSize({ width: 320, height: 660 });
    await page.getByLabel('语言').selectOption('en');
    await page.getByLabel('Dark').click();
    await expect(page.getByText(/terminal where you ran the installer/)).toBeVisible();
    await expect(page.getByText(/Ubuntu/)).toHaveCount(0);
    await expect(page.getByText('Missing or expired setup code?')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByLabel('Language').selectOption('zh');
    await createOwner(page);
    await page.getByRole('button', { name: '退出登录' }).click();
    await page.getByText('忘记密码？').click();
    await expect(page.locator('code')).toHaveText('sh prism.sh recover');
    await expect(page.locator('code')).toBeVisible();
  });
});

for (const ownerSetup of ['compose', 'source'] as const) {
  test.describe(ownerSetup, () => {
    test.use({ ownerSetup });
    test('shows the matching setup command without asking the owner to select a deployment', async ({ page }) => {
      await page.goto(url);
      await expect(page.locator('code')).toHaveText(ownerSetup === 'compose'
        ? 'docker compose exec prism node apps/server/dist/owner.js setup' : 'pnpm owner:init');
      await expect(page.getByRole('button', { name: /Docker Compose|源码部署/ })).toHaveCount(0);
    });
  });
}

test.describe('Compose control panel', () => {
  test.use({ ownerSetup: 'compose' });
  test('offers the host and container commands for setup and recovery without the installer', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 660 });
    await page.goto(url);
    const command = page.locator('code');
    await expect(page.getByText(/Compose 项目目录/)).toBeVisible();
    await expect(page.getByRole('button', { name: '服务器终端' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '容器终端' }).click();
    await expect(page.getByText(/管理面板.*\/opt\/prism/)).toBeVisible();
    await expect(command).toHaveText('node apps/server/dist/owner.js setup');
    await expect(page.getByText(/Ubuntu|prism\.sh|pnpm/)).toHaveCount(0);
    await page.getByLabel('语言').selectOption('en');
    await page.getByLabel('Dark').click();
    await expect(page.getByRole('button', { name: 'Container terminal' })).toHaveAttribute('aria-pressed', 'true');
    await expect(command).toHaveText('node apps/server/dist/owner.js setup');
    await page.getByRole('button', { name: 'Server terminal' }).click();
    await expect(command).toHaveText('docker compose exec prism node apps/server/dist/owner.js setup');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByLabel('Language').selectOption('zh');
    await createOwner(page);
    await page.getByRole('button', { name: '退出登录' }).click();
    await page.getByText('忘记密码？').click();
    await expect(command).toHaveText('docker compose exec prism node apps/server/dist/owner.js recover');
    await page.getByRole('button', { name: '容器终端' }).click();
    await expect(command).toHaveText('node apps/server/dist/owner.js recover');
    await expect(page.getByText(/Ubuntu|prism\.sh|pnpm/)).toHaveCount(0);
  });
});

test('opening the editor directly allows a tree retry without losing input', async ({ page, context }) => {
  await createOwner(page);
  const editor = await context.newPage();
  await editor.route(url => url.pathname === '/api/v1/documents', route => route.abort(), { times: 1 });
  await editor.goto(url + '/#new');
  await editor.getByLabel('文档标题').fill('直接打开');
  await sourceMode(editor);
  await editor.getByLabel('文档正文').fill('待保存');
  await editor.getByRole('button', { name: '载入失败，点击重试' }).click();
  await expect(editor.getByRole('navigation').getByText('还没有文档')).toBeVisible();
  await expect(editor.getByLabel('文档正文')).toHaveValue('待保存');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor.getByRole('heading', { level: 1 })).toHaveText('直接打开');
});

test('returns to the library for unknown links and retains language and theme', async ({ page }) => {
  await createOwner(page);
  await expect(page.getByRole('status')).toHaveCount(0);
  await expect(page.getByLabel('重新检查服务')).toHaveCount(0);
  await createDocument(page, 'Atlas', '项目概览', true);
  await page.goto(url + '/#unknown-section');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('我的知识库');
  await expect(page.getByRole('navigation').getByRole('link', { name: '我的知识库' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('article').getByRole('link', { name: /^Atlas / })).toBeVisible();
  const background = () => page.locator('body').evaluate(element => getComputedStyle(element).backgroundColor);
  const light = await background();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveClass('dark');
  await expect.poll(background).not.toBe(light);
  await page.getByLabel('浅色').click();
  await expect.poll(background).toBe(light);
  await page.getByLabel('语言').selectOption('en');
  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('My library');
  await expect(page).toHaveTitle('My library · Prism');
  await expect(page.locator('html')).not.toHaveClass('dark');
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await page.setViewportSize({ width: 360, height: 800 });
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
});

test('signs out, signs in and recovers from a fresh terminal code', async ({ page }) => {
  await createOwner(page);
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('登录 Prism');
  await page.reload();
  await page.getByLabel('用户名').fill(username);
  await page.getByLabel('密码', { exact: true }).fill('incorrect');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('用户名或密码错误。');
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('button', { name: '退出登录' }).click();
  await page.getByText('忘记密码？').click();
  await page.getByRole('button', { name: 'Docker Compose' }).click();
  await expect(page.locator('code')).toHaveText('docker compose exec prism node apps/server/dist/owner.js recover');
  await page.getByLabel('一次性码').fill(issueCode('recover'));
  const replacement = randomBytes(24).toString('base64url');
  await page.getByLabel('新密码', { exact: true }).fill(replacement);
  await page.getByLabel('确认新密码').fill(password);
  await page.getByText('重置密码并登录').click();
  await expect(page.getByRole('alert')).toHaveText('两次输入的密码不一致。');
  await page.getByLabel('确认新密码').fill(replacement);
  await page.getByText('重置密码并登录').click();
  await expect(page.getByText(username)).toBeVisible();
  await page.context().clearCookies();
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('登录 Prism');
  await expect(page.getByRole('navigation')).toHaveCount(0);
});

test('the access page retries a failed session check and stays readable in both themes', async ({ page }) => {
  await page.route('**/api/v1/auth/session', route => route.abort(), { times: 1 });
  await page.goto(url);
  await expect(page.getByRole('alert')).toBeVisible();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await expect(page.getByText('Set up your account')).toBeVisible();
  await expect(page.locator('html')).toHaveClass('dark');
  await page.setViewportSize({ width: 360, height: 800 });
  await page.getByRole('button', { name: 'Docker Compose' }).click();
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
});

test('shows retry only while the service is unavailable', async ({ page }) => {
  await page.route('**/health', route => route.abort(), { times: 1 });
  await page.goto(url);
  await expect(page.getByRole('status')).toHaveText('无法连接服务');
  await page.route('**/health', route => route.fulfill({
    status: 503, json: { service: 'prism', status: 'unavailable', version: '0.9.1' },
  }), { times: 1 });
  await page.getByLabel('重新检查服务').click();
  await expect(page.getByRole('status')).toHaveText('数据库不可用');
  await page.getByLabel('重新检查服务').click();
  await expect(page.getByRole('status')).toHaveCount(0);
  await expect(page.getByLabel('重新检查服务')).toHaveCount(0);
});

const example = [
  '## 发布前', '', '- [x] 版本核对', '- 回滚演练', '',
  '| 环境 | 状态 |', '| --- | --- |', '| 测试机 | 通过 |', '',
  '```ts', "const label = 'Atlas';", '```', '',
  '[说明](https://example.invalid/) ![示意图](https://example.invalid/private.png)',
  '<script>window.unsafe = true</script>', '',
].join('\n');

async function createDocument(page: Page, title: string, markdown: string, root = false) {
  await page.getByRole('main').getByRole('link', { name: root ? '新建文档' : '新建子文档', exact: true }).click();
  await page.getByLabel('文档标题').fill(title);
  await sourceMode(page);
  await page.getByLabel('文档正文').fill(markdown);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: title, exact: true })).toBeVisible();
}

test('the local admin launcher isolates data and cookies from a signed-in server', async ({ page, context }) => {
  await createOwner(page);
  await createDocument(page, '独立的持久库', '持久库正文', true);
  const child = spawn(process.execPath, ['scripts/dev-admin.mjs'], {
    env: { ...process.env, NODE_ENV: 'development', PRISM_DEV_PORT: '0', PRISM_SERVER_DATA_DIR: directory },
  });
  const tab = await context.newPage();
  try {
    const [output] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
    const address = String(output).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (!address) throw new Error('Expected a loopback test server');
    await tab.goto(address);
    await expect(tab.getByRole('heading', { level: 1 })).toHaveText('登录 Prism');
    await expect(tab.getByText(/本机测试环境/)).toBeVisible();
    await expect(tab.getByText('忘记密码？')).toHaveCount(0);
    await tab.getByLabel('用户名').fill('admin');
    await tab.getByLabel('密码', { exact: true }).fill('wrong');
    await tab.getByRole('button', { name: '登录', exact: true }).click();
    await expect(tab.getByRole('alert')).toHaveText('用户名或密码错误。');
    await tab.getByLabel('密码', { exact: true }).fill('admin');
    await tab.getByRole('button', { name: '登录', exact: true }).click();
    await expect(tab.getByText('写下第一篇文档')).toBeVisible();
    await expect(tab.getByText(/停止服务后数据将清空/)).toBeVisible();
    await createDocument(tab, '临时库', '测试正文', true);
    await tab.reload();
    await expect(tab.getByText('测试正文')).toBeVisible();
    await tab.getByRole('button', { name: '退出登录' }).click();
    await expect(tab.getByText(/本机测试环境/)).toBeVisible();
    await page.reload();
    await expect(page.getByText('持久库正文')).toBeVisible();
    await expect(page.getByText('临时库')).toHaveCount(0);
  } finally {
    await tab.close();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
});

test('writes nested pages, previews Markdown without remote loads and restarts with the same IDs', async ({ page }) => {
  const external: string[] = [];
  await page.route('https://example.invalid/**', r => { external.push(r.request().url()); return r.abort(); });
  await createOwner(page);
  await createDocument(page, '项目', '项目概览', true);
  await createDocument(page, 'Atlas', 'Atlas 概览');
  await createDocument(page, '发布检查清单', example);
  const hash = new URL(page.url()).hash;
  await expect(page.getByRole('table')).toContainText('测试机');
  await expect(page.locator('pre code')).toContainText('Atlas');
  await expect(page.locator('article script, article img')).toHaveCount(0);
  await page.getByRole('button', { name: '收起「项目」' }).click();
  await expect(page.getByRole('navigation').getByText('Atlas')).toHaveCount(0);
  expect(new URL(page.url()).hash).toBe(hash);
  await page.getByRole('button', { name: '展开「项目」' }).click();
  await page.getByRole('navigation').getByText('Atlas', { exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Atlas');
  await page.getByRole('article').getByText('发布检查清单', { exact: true }).click();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await sourceMode(page);
  await expect(page.getByLabel('文档正文')).toHaveValue(example);
  await page.getByRole('button', { name: '预览' }).click();
  await expect(page.getByRole('table')).toBeVisible();
  await sourceMode(page);
  await expect(page.getByLabel('文档正文')).toHaveValue(example);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  await page.getByText('退出登录').click();
  await expect(page.getByLabel('用户名')).toBeVisible();
  await page.goto('about:blank');
  app.server.closeAllConnections();
  await app.close();
  app = buildApp({ storage: openStorage(directory), webRoot: resolve('apps/web/dist') });
  url = await app.listen({ host: '127.0.0.1', port: 0 });
  await page.goto(url + hash);
  await page.getByLabel('用户名').fill(username);
  await page.getByLabel('密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('发布检查清单');
  await expect(page.getByRole('navigation').getByText('Atlas', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await sourceMode(page);
  await expect(page.getByLabel('文档正文')).toHaveValue(example);
  expect(external).toEqual([]);
});

test('two tabs reconcile a conflict without dropping drafts or submitting twice', async ({ page, context }) => {
  await createOwner(page);
  await createDocument(page, 'Atlas', '共同起点', true);
  const second = await context.newPage();
  await second.goto(page.url());
  for (const tab of [page, second]) {
    await tab.getByRole('button', { name: '编辑', exact: true }).click();
    await sourceMode(tab);
  }
  await page.getByLabel('文档正文').fill('先保存的编辑');
  await second.getByLabel('文档正文').fill('第二份草稿');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  await second.getByRole('button', { name: '保存', exact: true }).click();
  await expect(second.getByRole('alert')).toContainText('草稿已保留');
  await expect(second.getByText('先保存的编辑')).toBeVisible();
  await expect(second.getByLabel('文档正文')).toHaveValue('第二份草稿');
  await second.getByRole('button', { name: '基于最新版继续编辑' }).click();
  await second.getByLabel('文档正文').fill('合并后的内容');
  await second.route('**/api/v1/documents/*', async route => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  await second.getByRole('button', { name: '保存', exact: true }).click();
  await expect(second.getByRole('alert')).toContainText('重新保存');
  await expect(second.getByLabel('文档正文')).toHaveValue('合并后的内容');
  await second.getByRole('button', { name: '保存', exact: true }).click();
  await expect(second.getByText(/更新 · 第 3 版$/)).toBeVisible();
  await expect(second.getByText('合并后的内容')).toBeVisible();
});

test('wrong write receipts and unrelated conflicts keep a draft and its original request retryable', async ({ page }) => {
  await createOwner(page);
  await createDocument(page, 'Atlas', '初稿', true);
  const current = page.url();
  const requests: unknown[] = [];
  await page.route('**/api/v1/documents/*', async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    requests.push(route.request().postDataJSON());
    const response = await route.fetch();
    const saved = await response.json();
    const unrelated = { ...saved, id: 'another', title: '其他文档' };
    if (requests.length === 1) return route.fulfill({ json: unrelated });
    if (requests.length === 2) return route.fulfill({ status: 409, json: { error: 'conflict', latest: unrelated } });
    if (requests.length === 3) return route.fulfill({ json: { ...saved, version: saved.version + 1 } });
    return route.fulfill({ response });
  });
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await sourceMode(page);
  const draft = page.getByLabel('文档正文');
  await draft.fill('改动后');
  const save = page.getByRole('button', { name: '保存', exact: true });
  for (let n = 0; n < 3; n++) {
    await save.click();
    await expect(save).toBeEnabled();
    await expect(page.getByRole('alert')).toContainText('重新保存');
    await expect(draft).toHaveValue('改动后');
    await expect(page).toHaveURL(current);
  }
  await save.click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  expect(requests).toHaveLength(4);
  expect(requests).toEqual(Array(4).fill(requests[0]));
});

test('switching pages and a failed focus refresh preserve the current tab draft', async ({ page }) => {
  await createOwner(page);
  await createDocument(page, '首页', '开始', true);
  await page.getByRole('main').getByText('新建子文档').click();
  await page.getByLabel('文档标题').fill('实践记录');
  await sourceMode(page);
  await page.getByLabel('文档正文').fill('保留未保存的正文');
  await page.getByRole('navigation').getByText('首页', { exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('首页');
  await page.getByRole('navigation').getByText('实践记录').click();
  await sourceMode(page);
  await expect(page.getByLabel('文档正文')).toHaveValue('保留未保存的正文');
  await page.route('**/api/v1/auth/session', r => r.abort(), { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByLabel('文档正文')).toHaveValue('保留未保存的正文');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('实践记录');
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await expect(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveClass('dark');
});
