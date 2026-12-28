import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import type { LibraryPage, TrashRequest } from '../../packages/contracts/dist/index.js';
import { Agents, Documents, OwnerAuth, type AgentSession } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Library = {
  url: string;
  owner: string;
  docs: Documents;
  agent: AgentSession;
  root: LibraryPage;
  child: LibraryPage;
  sourceId: string;
  remove: (id: string) => void;
};

const test = base.extend<{ library: Library }>({
  library: async ({ context }, use) => {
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
      const root = docs.write(owner, null, { title: 'Atlas', baseVersion: 0, requestId: randomUUID() });
      const agents = new Agents(storage.agents);
      const reader = agents.create(owner, { name: 'Atlas reader', rootId: root.id });
      const agent = agents.authenticate(reader.apiKey);
      const bytes = Buffer.from('合成文件');
      const upload = docs.attachments.upload(owner, {
        id: randomUUID(), name: '记录.txt', size: bytes.length, offset: 0,
      }, bytes);
      const first = docs.write(owner, null, {
        title: '子文档', parentId: root.id, baseVersion: 0, requestId: randomUUID(), markdown: '初版', uploadIds: [upload.id],
      });
      const child = docs.write(owner, first.id, { baseVersion: 1, requestId: randomUUID(), markdown: '修订后的正文' });
      const source = docs.sources.write(owner, null, {
        title: '独立资料', text: '旧版证据', documentId: child.id, documentVersion: child.version,
        baseVersion: 0, requestId: randomUUID(),
      });
      function remove(id: string) {
        const { operation, treeVersion, baseVersion, sourceVersion, previewToken } = docs.trash.preview(owner, id, 'trash');
        docs.trash.apply(owner, id, { operation, treeVersion, baseVersion, sourceVersion, previewToken, requestId: randomUUID() });
      }
      await use({ url, owner, docs, agent, root, child, sourceId: source.id, remove });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });
const dialog = (page: Page) => page.getByRole('dialog');

for (const action of ['trashed', 'moved']) {
  test('loading more documents recovers when the last visible item is ' + action, async ({ page, library }) => {
    const { docs, owner, url, remove, root } = library;
    for (let i = 1; i <= 54; i++) {
      docs.write(owner, null, { title: '文档 ' + i, baseVersion: 0, requestId: randomUUID() });
    }
    const cursor = docs.list(owner, {}).next!;
    await page.goto(url);
    if (action === 'moved') {
      await page.setViewportSize({ width: 360, height: 800 });
      await page.getByLabel('语言').selectOption('en');
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(page.locator('html')).toHaveClass('dark');
      await button(page, 'Open navigation').click();
    }
    const navigation = page.getByRole('navigation');
    const entries = navigation.locator('a[href^="#doc/"]');
    await expect(entries).toHaveCount(50);
    if (action === 'trashed') remove(cursor);
    else {
      const parentId = root.id;
      const { treeVersion, baseVersion, previewToken, expands } = docs.tree.preview(owner, cursor, { parentId });
      docs.tree.apply(owner, cursor, 'move', {
        requestId: randomUUID(), parentId, treeVersion, baseVersion, previewToken, acceptExpansion: expands,
      });
    }
    await navigation.getByRole('button', { name: action === 'moved' ? 'Load more' : '加载更多' }).click();
    await expect(entries).toHaveCount(54);
    await expect(navigation.locator('a[href="#doc/' + cursor + '"]')).toHaveCount(0);
    expect(await entries.allTextContents()).toEqual(docs.list(owner, { limit: '100' }).items.map(item => item.title));
    expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  });
}

test('the owner can cancel or restore a complete branch without losing revisions, files or independent source access', async ({ page, library }) => {
  const { url, root, docs, owner, agent, child, sourceId } = library;
  await page.goto(url + '/#doc/' + root.id);
  await button(page, '移入回收站').click();
  await expect(dialog(page)).toContainText('共 2 篇');
  await expect(dialog(page)).toContainText('当前文档附件 1 个');
  await expect(dialog(page)).toContainText('关联或引用的资料 1 份');
  await expect(dialog(page)).toContainText('Atlas reader');
  await button(page, '取消').click();
  expect(docs.trash.list(owner).items).toHaveLength(0);
  await button(page, '移入回收站').click();
  await button(page, '确认移入回收站').click();
  await expect(page).toHaveURL(url + '/#trash');
  await expect(page.getByRole('navigation').getByText('Atlas', { exact: true })).toHaveCount(0);
  expect(() => docs.read(agent, child.id)).toThrow('missing');
  expect(docs.sources.read(agent, sourceId)).toMatchObject({ text: '旧版证据', documents: [] });
  await button(page, '恢复「Atlas」').click();
  await expect(dialog(page)).toContainText('恢复后以下连接将可访问这些文档');
  await expect(dialog(page)).toContainText('Atlas reader');
  await button(page, '确认恢复').click();
  await expect(page).toHaveURL(url + '/#doc/' + root.id);
  expect(docs.read(agent, child.id)).toMatchObject({ version: 2, markdown: child.markdown });
  expect(docs.revision(owner, child.id, '1')).toMatchObject({ markdown: '初版', attachments: [{ name: '记录.txt' }] });
  await page.getByRole('article').getByRole('link', { name: /^子文档 / }).click();
  await expect(page.getByText(child.markdown, { exact: true })).toBeVisible();
  await link(page, '回收站').click();
  await expect(page.getByText('回收站为空')).toBeVisible();
});

test('new descendants invalidate a trash preview and retry after a lost reply reuses the exact request', async ({ page, library }) => {
  const { url, root, docs, owner } = library;
  await page.goto(url + '/#doc/' + root.id);
  await button(page, '移入回收站').click();
  const confirm = button(page, '确认移入回收站');
  await expect(confirm).toBeEnabled();
  docs.write(owner, null, { title: '预览后新增', parentId: root.id, requestId: randomUUID(), baseVersion: 0 });
  await confirm.click();
  await expect(dialog(page).getByRole('alert')).toContainText('重新预览');
  expect(docs.trash.list(owner).items).toHaveLength(0);
  await button(page, '重新预览').click();
  await expect(dialog(page)).toContainText('共 3 篇');
  const attempts: TrashRequest[] = [];
  await page.route(url + '/api/v1/documents/' + root.id + '/trash', async route => {
    attempts.push(route.request().postDataJSON());
    if (attempts.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await confirm.click();
  await expect(dialog(page).getByRole('alert')).toContainText('未能确认操作结果');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await button(page, '重试原请求').click();
  await expect(page).toHaveURL(url + '/#trash');
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toEqual(attempts[1]);
  expect(docs.trash.list(owner).items).toMatchObject([{ id: root.id, count: 3 }]);
});

const unloadBlocked = (page: Page) => page.evaluate(() =>
  !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));

test('back and reload protect an uncertain trash request until its exact retry succeeds', async ({ page, library }) => {
  const { url, root, docs, owner } = library;
  const current = url + '/#doc/' + root.id;
  await page.goto(url + '/#home');
  await page.getByRole('navigation').getByRole('link', { name: root.title, exact: true }).click();
  await button(page, '移入回收站').click();
  const attempts: TrashRequest[] = [];
  await page.route(url + '/api/v1/documents/' + root.id + '/trash', async route => {
    attempts.push(route.request().postDataJSON());
    if (attempts.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await button(page, '确认移入回收站').click();
  await expect(button(page, '重试原请求')).toBeVisible();
  expect(await unloadBlocked(page)).toBe(true);
  const prompts: string[] = [];
  page.on('dialog', async prompt => {
    prompts.push(prompt.message());
    await prompt.dismiss();
  });
  await page.goBack();
  await expect.poll(() => prompts[0]).toContain('操作结果尚未确认');
  await expect(page).toHaveURL(current);
  await button(page, '重试原请求').click();
  await expect(page).toHaveURL(url + '/#trash');
  await expect(dialog(page)).toHaveCount(0);
  expect(await unloadBlocked(page)).toBe(false);
  expect(prompts).toHaveLength(1);
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toEqual(attempts[1]);
  expect(docs.trash.list(owner).items).toHaveLength(1);
});

test('navigation waits for a restore, then an explicit departure refreshes the tree after a lost response', async ({ page, library }) => {
  const { url, root, remove } = library;
  remove(root.id);
  await page.goto(url + '/#trash');
  await button(page, '恢复「Atlas」').click();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route(url + '/api/v1/documents/' + root.id + '/trash', async route => {
    await gate;
    await route.fetch();
    await route.abort();
  });
  await button(page, '确认恢复').click();
  try {
    await expect(button(page, '取消')).toBeDisabled();
    expect(await unloadBlocked(page)).toBe(true);
    await page.goto(url + '/#home');
    await expect(page).toHaveURL(url + '/#trash');
    await expect(dialog(page)).toBeVisible();
  } finally {
    release();
  }
  await expect(button(page, '重试原请求')).toBeVisible();
  let message = '';
  page.once('dialog', async prompt => {
    message = prompt.message();
    await prompt.accept();
  });
  await page.goto(url + '/#home');
  await expect(dialog(page)).toHaveCount(0);
  await expect(page.getByRole('navigation').getByRole('link', { name: root.title, exact: true })).toBeVisible();
  expect(message).toContain('操作结果尚未确认');
  expect(await unloadBlocked(page)).toBe(false);
});

test('only drafts within the affected branch block trash, including unsaved new children', async ({ page, library }) => {
  const { url, root, child, docs, owner } = library;
  const other = docs.write(owner, null, { title: '其他文档', baseVersion: 0, requestId: randomUUID() });
  await page.goto(url + '/#doc/' + child.id);
  await button(page, '编辑').click();
  await page.getByLabel('文档标题').fill('已有修订草稿');
  await page.goto(url + '/#new/' + root.id);
  await page.getByLabel('文档标题').fill('未提交子页');
  await page.goto(url + '/#doc/' + root.id);
  await button(page, '移入回收站').click();
  await expect(dialog(page).getByRole('alert')).toContainText('已有修订草稿');
  await expect(dialog(page).getByRole('alert')).toContainText('未提交子页');
  await expect(button(page, '确认移入回收站')).toBeDisabled();
  await dialog(page).getByRole('link', { name: '已有修订草稿' }).click();
  await expect(page.getByLabel('文档标题')).toHaveValue('已有修订草稿');
  await page.goto(url + '/#doc/' + other.id);
  await button(page, '移入回收站').click();
  await button(page, '确认移入回收站').click();
  await expect(page).toHaveURL(url + '/#trash');
  await link(page, '未提交子页').click();
  await expect(page.getByLabel('文档标题')).toHaveValue('未提交子页');
  expect(docs.trash.list(owner).items).toMatchObject([{ id: other.id }]);
});

test('a draft stays readable when another tab trashes its ancestor and is editable again after restore', async ({ page, library }) => {
  const { url, child, remove, root } = library;
  await page.goto(url + '/#doc/' + child.id);
  await button(page, '编辑').click();
  await button(page, 'Markdown 源码').click();
  await page.getByLabel('文档正文').fill('跨标签页保留的编辑');
  remove(root.id);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByLabel('文档正文')).toHaveAttribute('readonly', '');
  await expect(page.getByLabel('文档正文')).toHaveValue('跨标签页保留的编辑');
  await link(page, '查看回收站').click();
  await button(page, '恢复「Atlas」').click();
  await button(page, '确认恢复').click();
  await expect(page).toHaveURL(url + '/#doc/' + root.id);
  await page.getByRole('navigation').locator('section').getByRole('link', { name: child.title }).click();
  await button(page, 'Markdown 源码').click();
  await expect(page.getByLabel('文档正文')).toBeEditable();
  await expect(page.getByLabel('文档正文')).toHaveValue('跨标签页保留的编辑');
});

test('separate batches require parent-first restore and a trashed entry can still be revoked', async ({ page, library }) => {
  const { url, root, child, remove, agent } = library;
  remove(child.id);
  remove(root.id);
  await page.goto(url + '/#trash');
  await button(page, '恢复「子文档」').click();
  await expect(dialog(page).getByRole('alert')).toContainText('请先恢复上级文档');
  await button(page, '取消').click();
  await button(page, 'Agent 接入').click();
  await expect(dialog(page).getByText('原入口在回收站', { exact: true })).toBeVisible();
  await expect(dialog(page).locator('a[href^="#doc/"]')).toHaveCount(0);
  const id = agent.authorize().id;
  let message = '';
  page.once('dialog', async prompt => {
    message = prompt.message();
    await prompt.accept();
  });
  await button(page, '撤销').click();
  await expect(dialog(page).getByText('已撤销')).toBeVisible();
  expect(message).toContain('Atlas reader · ' + id.slice(0, 8));
  expect(message).toContain('全部文档、资料、模板和规则');
  await page.keyboard.press('Escape');
  await button(page, '恢复「Atlas」').click();
  await expect(dialog(page)).toContainText('没有受影响的连接');
  await button(page, '确认恢复').click();
  await expect(page).toHaveURL(url + '/#doc/' + root.id);
  await link(page, '回收站').click();
  await button(page, '恢复「子文档」').click();
  await button(page, '确认恢复').click();
  await expect(page).toHaveURL(url + '/#doc/' + child.id);
  expect(() => agent.authorize()).toThrow('unauthorized');
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 800 });
  await button(page, 'Open navigation').click();
  await link(page, 'Trash').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Trash');
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
});
