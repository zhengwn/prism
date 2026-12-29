import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import type { LibraryPage, RestoreRevision } from '../../packages/contracts/dist/index.js';
import { Agents, Documents, OwnerAuth, type AgentSession } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Review = {
  current: string;
  restoreUrl: string;
  docs: Documents;
  owner: string;
  reader: AgentSession;
  first: LibraryPage;
  second: LibraryPage;
  third: LibraryPage;
};

const test = base.extend<{ review: Review }>({
  review: async ({ context }, use) => {
    const storage = openMemoryStorage();
    const app = buildApp({ storage, localMcp: true, webRoot: resolve('apps/web/dist') });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const auth = new OwnerAuth(storage.auth);
      const session = await auth.authenticate('setup', {
        username: 'tester', password: randomUUID(), code: auth.issueCode('setup'),
      });
      if (typeof session === 'string') throw new Error('Fixture setup failed');
      await context.addCookies([{ name: 'prism_agent_test_session', value: session.token, url }]);
      const owner = storage.auth.owner()!.id;
      const docs = new Documents(storage.documents);
      const agents = new Agents(storage.agents);
      const root = docs.write(owner, null, { title: 'Atlas', requestId: randomUUID(), baseVersion: 0 });
      const issue = (name: string, access: string) => agents.create(owner, { rootId: root.id, name, access });
      const a = issue('整理助手', 'create');
      const c = issue('验证助手', 'write');
      const reader = agents.authenticate(issue('读者', 'read').apiKey);
      const first = docs.write(agents.authenticate(a.apiKey), null, {
        parentId: root.id, requestId: randomUUID(), baseVersion: 0,
        title: '首次安装复盘', markdown: '验证范围\r\n\r\n初稿只记录首次安装。\r\n',
      });
      const second = docs.write(owner, first.id, {
        requestId: randomUUID(), baseVersion: 1,
        title: '安装验证范围', markdown: '验证范围\n\n仅确认测试机 A 首次启动。',
      });
      const third = docs.write(agents.authenticate(c.apiKey), first.id, {
        requestId: randomUUID(), baseVersion: 2, title: '升级结果复盘', append: '\n\n升级安装成功。',
      });
      agents.revoke(owner, a.connection.id);
      agents.revoke(owner, c.connection.id);
      await use({
        current: url + '/#doc/' + first.id, restoreUrl: url + '/api/v1/documents/' + first.id + '/restore',
        docs, owner, reader, first, second, third,
      });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

async function compare(page: Page, version: number) {
  await page.getByRole('button', { name: '比较版本', exact: true }).click();
  await page.getByLabel('对照版号').fill(String(version));
  await page.getByRole('button', { name: '查看差异', exact: true }).click();
  return page.getByRole('region', { name: '版本差异', exact: true });
}

async function previewRestore(page: Page, review: Review, reason: string) {
  await page.goto(review.current + '/revisions/2');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(review.second.title);
  await page.getByRole('button', { name: '恢复此版本', exact: true }).click();
  await page.getByLabel('恢复原因（可选）').fill(reason);
  return page.getByRole('button', { name: '确认恢复', exact: true });
}

test('a restored revision keeps the previous link, text and revoked author available for review', async ({ page, review }) => {
  const { current, docs, second, third, reader } = review;
  const history = page.getByRole('link', { name: '修订历史', exact: true });
  const heading = page.getByRole('heading', { level: 1 });
  const main = page.getByRole('main');
  await page.goto(current);
  await expect(main).toContainText('Agent · 验证助手');
  await history.click();
  await expect(page).toHaveURL(current + '/revisions/3');
  const permalink = page.url();
  await expect(heading).toHaveText(third.title);
  await expect(main).toContainText('升级安装成功。');
  await expect(page.getByRole('link', { name: '查看第 1 版' })).toContainText('整理助手');
  await page.getByRole('link', { name: '查看第 2 版' }).click();
  await expect(heading).toHaveText(second.title);
  const reason = '升级记录属于其他应用';
  await page.getByRole('button', { name: '恢复此版本', exact: true }).click();
  await page.getByLabel('恢复原因（可选）').fill(reason);
  expect(docs.read(reader, third.id).version).toBe(3);
  await page.getByRole('button', { name: '确认恢复', exact: true }).click();
  await expect(page).toHaveURL(current);
  await expect(heading).toHaveText(second.title);
  await expect(main).toContainText(/tester.*第 4 版/);
  await expect(main).not.toContainText('升级安装成功。');
  expect(docs.read(reader, third.id)).toMatchObject({ version: 4, title: second.title, markdown: second.markdown });
  await history.click();
  await expect(page).toHaveURL(current + '/revisions/4');
  await expect(main).toContainText('恢复自第 2 版');
  await expect(main).toContainText(reason);
  await page.goto(permalink);
  await page.reload();
  await expect(heading).toHaveText(third.title);
  await expect(main).toContainText('Agent · 验证助手');
  await expect(main).toContainText('升级安装成功。');
  await expect(page.getByRole('link', { name: '已有新版，查看第 4 版' })).toBeVisible();
});

test('two non-current versions show the changed title, raw lines and line endings in both themes', async ({ page, review }) => {
  await page.goto(review.current + '/revisions/1');
  const diff = await compare(page, 2);
  await expect(diff).toContainText('原版本 · 第 1 版');
  await expect(diff).toContainText('对照版本 · 第 2 版');
  await expect(diff).toContainText(review.first.title);
  await expect(diff).toContainText(review.second.title);
  await expect(diff).toContainText('标题已更改');
  const oldLine = diff.getByRole('row').filter({ hasText: '初稿只记录首次安装。' });
  const newLine = diff.getByRole('row').filter({ hasText: '仅确认测试机 A 首次启动。' });
  await expect(oldLine.getByRole('cell').first()).toHaveText('3');
  await expect(oldLine).toContainText(/删除.*CRLF/);
  await expect(newLine.getByRole('cell').nth(1)).toHaveText('3');
  await expect(newLine).toContainText(/新增.*末尾无换行/);
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(page.locator('html')).toHaveClass('dark');
  await expect(page.getByRole('region', { name: 'Revision differences' })).toContainText('After · Version 2');
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
});

test('long revisions with unchanged titles support independent source paging', async ({ page, review }) => {
  const { docs, third, owner, current } = review;
  for (const baseVersion of [3, 4]) {
    const markdown = Array.from({ length: 410 }, (_, i) => '版本' + (baseVersion + 1) + '行' + (i + 1)).join('\n');
    docs.write(owner, third.id, { baseVersion, requestId: randomUUID(), markdown });
  }
  await page.goto(current + '/revisions/4');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(third.title);
  const diff = await compare(page, 5);
  await expect(diff).toContainText('标题未更改');
  const before = diff.getByRole('region', { name: '原版本 · 第 4 版', exact: true });
  const after = diff.getByRole('region', { name: '对照版本 · 第 5 版', exact: true });
  await expect(before.getByText('版本4行1', { exact: true })).toBeVisible();
  const left = before.getByRole('list');
  const right = after.getByRole('list');
  const bottom = (element: HTMLElement | SVGElement) => { element.scrollTop = element.scrollHeight; };
  await left.evaluate(bottom);
  await right.evaluate(bottom);
  const rightOffset = await right.evaluate(element => element.scrollTop);
  expect(rightOffset).toBeGreaterThan(0);
  await before.getByRole('button', { name: '下一页' }).click();
  await expect(before.getByText('版本4行1', { exact: true })).toHaveCount(0);
  await expect(before.getByRole('spinbutton')).toHaveValue('2');
  await expect(after.getByRole('spinbutton')).toHaveValue('1');
  await expect(after.getByText('版本5行1', { exact: true })).toBeVisible();
  await expect(left).toHaveJSProperty('scrollTop', 0);
  await expect(before.getByText('版本4行97', { exact: true })).toBeInViewport();
  await left.evaluate(bottom);
  await before.getByRole('button', { name: '上一页' }).click();
  await expect(left).toHaveJSProperty('scrollTop', 0);
  await left.evaluate(bottom);
  await before.getByRole('spinbutton').fill('3');
  await expect(left).toHaveJSProperty('scrollTop', 0);
  await expect(before.getByText('版本4行193', { exact: true })).toBeInViewport();
  await expect(right).toHaveJSProperty('scrollTop', rightOffset);
});

test('history pagination keeps the selected row and protects an open draft from restoration', async ({ page, review }) => {
  const { current, docs, owner, third } = review;
  for (let baseVersion = 3; baseVersion < 32; baseVersion++) {
    docs.write(owner, third.id, { requestId: randomUUID(), baseVersion, markdown: '正文 ' + baseVersion });
  }
  await page.goto(current);
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
  await page.getByLabel('文档正文').fill('暂不提交的修正');
  await page.goto(current + '/revisions/32');
  const oldest = page.getByRole('link', { name: '查看第 1 版', exact: true });
  await page.getByRole('button', { name: '更早的修订' }).click();
  await oldest.click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(review.first.title);
  await expect(oldest).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('button', { name: '恢复此版本' })).toBeDisabled();
  await page.getByRole('link', { name: '返回当前文档' }).click();
  await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
  await expect(page.getByLabel('文档正文')).toHaveValue('暂不提交的修正');
  expect(docs.read(owner, third.id).version).toBe(32);
});

test('confirmation refreshes on the selected revision and timeline even if another edit follows it', async ({ page, review }) => {
  const { docs, owner, third, current } = review;
  const focus = () => page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const confirmed = page.getByText('已确认', { exact: true });
  await page.goto(current + '/revisions/3');
  await expect(page.getByText('本版未确认')).toBeVisible();
  await expect(page.getByRole('link', { name: '查看第 3 版' })).toBeVisible();
  docs.reviews.confirm(owner, third.id, { requestId: randomUUID(), baseVersion: 3 });
  await focus();
  await expect(confirmed).toHaveCount(2);
  docs.write(owner, third.id, { requestId: randomUUID(), baseVersion: 3, markdown: '新结论' });
  await focus();
  await page.getByRole('link', { name: '查看第 4 版', exact: true }).click();
  await expect(page.getByText('本版未确认')).toBeVisible();
  const diff = await compare(page, 1);
  await expect(diff).toContainText('对照版本 · 第 1 版');
  docs.reviews.confirm(owner, third.id, { requestId: randomUUID(), baseVersion: 4 });
  docs.write(owner, third.id, { requestId: randomUUID(), baseVersion: 4, markdown: '未确认的新结论' });
  await focus();
  await expect(page.getByRole('link', { name: '查看第 5 版', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '查看第 5 版', exact: true })).not.toContainText('已确认');
  await expect(page.getByRole('link', { name: '查看第 4 版', exact: true })).toContainText('已确认');
  await expect(confirmed).toHaveCount(3);
  await expect(page.getByText('本版未确认')).toHaveCount(0);
  await expect(diff).toContainText('对照版本 · 第 1 版');
});

test('a missing or malformed fixed revision never falls back to the current body', async ({ page, review }) => {
  for (const version of ['999', '0', 'invalid']) {
    const missing = review.current + '/revisions/' + version;
    await page.goto(missing);
    await expect(page.getByText('找不到这个修订版本。', { exact: true })).toBeVisible();
    await expect(page).toHaveURL(missing);
    await expect(page.getByRole('heading', { level: 1, name: review.third.title })).toHaveCount(0);
    await expect(page.getByRole('main')).not.toContainText('升级安装成功。');
    await expect(page.getByRole('button', { name: '恢复此版本' })).toHaveCount(0);
  }
});

test('a concurrent edit forces a fresh review and a second explicit confirmation', async ({ page, review }) => {
  const { docs, owner, third, current, restoreUrl } = review;
  const submissions: RestoreRevision[] = [];
  page.on('request', request => {
    if (request.url() === restoreUrl) submissions.push(request.postDataJSON());
  });
  const confirm = await previewRestore(page, review, '需重新核对');
  const latest = docs.write(owner, third.id, { requestId: randomUUID(), baseVersion: 3, markdown: '并发核对的新证据' });
  await confirm.click();
  await expect(page.getByRole('alert')).toContainText('当前版本已变更');
  await expect(page.getByRole('button', { name: '确认恢复', disabled: false })).toHaveCount(0);
  expect(docs.read(owner, third.id)).toEqual(latest);
  await page.getByRole('button', { name: '重新核对', exact: true }).click();
  await expect(confirm).toBeEnabled();
  await expect(page.getByRole('region', { name: '版本差异' })).toContainText(latest.markdown);
  await expect(page.getByLabel('恢复原因（可选）')).toHaveValue('需重新核对');
  expect(submissions).toHaveLength(1);
  await confirm.click();
  await expect(page).toHaveURL(current);
  expect(submissions).toMatchObject([{ baseVersion: 3, sourceVersion: 2 }, { baseVersion: 4, sourceVersion: 2 }]);
  expect(docs.read(owner, third.id)).toMatchObject({ version: 5, markdown: review.second.markdown });
  expect(docs.revision(owner, third.id, '4').markdown).toBe(latest.markdown);
});

for (const committed of [false, true]) {
  test('restore retries reuse one request after ' + (committed ? 'response loss' : 'request loss'), async ({ page, review }) => {
    const { docs, owner, third, current, restoreUrl } = review;
    const reason = '恢复同一验证范围';
    const confirm = await previewRestore(page, review, reason);
    const submissions: RestoreRevision[] = [];
    await page.route(restoreUrl, async route => {
      submissions.push(route.request().postDataJSON());
      if (submissions.length > 1) return route.continue();
      if (committed) await route.fetch();
      await route.abort();
    });
    await confirm.click();
    await expect(page.getByRole('alert')).toContainText('未能确认恢复结果');
    await expect(page.getByLabel('恢复原因（可选）')).toBeDisabled();
    expect(docs.read(owner, third.id).version).toBe(committed ? 4 : 3);
    await page.getByRole('button', { name: '重试恢复', exact: true }).click();
    await expect(page).toHaveURL(current);
    expect(submissions).toHaveLength(2);
    expect(submissions[0]).toMatchObject({ requestId: expect.any(String), sourceVersion: 2, baseVersion: 3, reason });
    expect(submissions[1]).toEqual(submissions[0]);
    expect(docs.history(owner, third.id, {}).items.map(item => item.version)).toEqual([4, 3, 2, 1]);
  });
}
