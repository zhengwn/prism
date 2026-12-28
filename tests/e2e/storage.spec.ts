import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, test as base, type Page } from '@playwright/test';
import { buildApp } from '../../apps/server/dist/app.js';
import { Documents, OwnerAuth } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Library = {
  url: string;
  docs: Documents;
  owner: string;
  upload: (name: string, content: string, pending?: boolean) => string;
  remove: (id: string) => void;
};

const test = base.extend<{ library: Library }>({
  library: async ({ context }, use) => {
    const storage = openMemoryStorage();
    const app = buildApp({ storage, webRoot: resolve('apps/web/dist') });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const docs = new Documents(storage.documents);
    try {
      const auth = new OwnerAuth(storage.auth);
      const session = await auth.authenticate('setup', {
        username: 'tester', password: randomUUID(), code: auth.issueCode('setup'),
      });
      if (typeof session === 'string') throw new Error('Fixture setup failed');
      await context.addCookies([{ name: 'prism_test_session', value: session.token, url }]);
      const owner = storage.auth.owner()!.id;
      function upload(name: string, content: string, pending = false) {
        const bytes = Buffer.from(content);
        return docs.attachments.upload(owner, {
          id: randomUUID(), name, offset: 0, size: bytes.length + Number(pending),
        }, bytes).id;
      }
      function remove(id: string) {
        const { operation, treeVersion, baseVersion, sourceVersion, previewToken } = docs.trash.preview(owner, id, 'trash');
        docs.trash.apply(owner, id, { operation, treeVersion, baseVersion, sourceVersion, previewToken, requestId: randomUUID() });
      }
      await use({ url, docs, owner, upload, remove });
    } finally {
      await context.close();
      docs.attachments.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

const stamp = (baseVersion = 0) => ({ requestId: randomUUID(), baseVersion });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });

test('local inventory deduplicates content and separates retained files from a read-only cleanup preview', async ({ page, library }) => {
  const { url, docs, owner, upload, remove } = library;
  const path = url + '/api/v1/attachment-storage';
  const methods: string[] = [];
  page.on('request', request => { if (request.url() === path) methods.push(request.method()); });
  await page.goto(url);
  await link(page, '附件存储').click();
  const article = page.getByRole('article');
  await expect(article).toContainText('本机暂无附件');
  const current = docs.write(owner, null, { ...stamp(), title: '在用', uploadIds: [upload('原件.txt', 'a')] });
  docs.sources.write(owner, null, { ...stamp(), title: '独立资料', uploadIds: [upload('同内容.txt', 'a')] });
  docs.write(owner, current.id, { ...stamp(1), uploadIds: [upload('旧附件.txt', 'abc')] });
  docs.restore(owner, current.id, { ...stamp(2), sourceVersion: 1 });
  const trash = docs.write(owner, null, { ...stamp(), title: '待恢复', uploadIds: [upload('回收.txt', 'ab')] });
  remove(trash.id);
  upload('等待提交.txt', 'abcd');
  upload('暂存.txt', 'abcde', true);
  await page.route(path, route => route.fulfill({ status: 503, json: { error: '/private/diagnostics' } }), { times: 1 });
  await button(page, '刷新').click();
  await expect(article.getByRole('alert')).toContainText('未能载入附件信息');
  await expect(article).not.toContainText('/private');
  await button(page, '刷新').click();
  const amount = (label: string) => article.locator('dl > div').filter({ has: page.getByText(label, { exact: true }) });
  for (const [index, label] of ['在用', '仅回收站', '仅历史版本', '未绑定文件', '上传暂存'].entries()) {
    await expect(amount(label)).toContainText('1 个文件');
    await expect(amount(label)).toContainText((index + 1) + ' 字节');
  }
  await expect(amount('其中缺失或大小不符')).toContainText('0 个文件');
  await expect(article).toContainText('请勿直接删除');
  await expect(article.getByRole('button')).toHaveCount(1);
  expect(methods.length).toBeGreaterThanOrEqual(3);
  expect(methods.every(method => method === 'GET')).toBe(true);
  await page.setViewportSize({ width: 360, height: 760 });
  await page.getByLabel('语言').selectOption('en');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveClass('dark');
  await expect(article.getByRole('heading', { level: 1 })).toHaveText('Attachment storage');
  await expect(article).toContainText('Cleanup preview');
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
});

test('where used opens pinned versions across filenames, marks trash and retries the same next page', async ({ page, library }) => {
  const { url, docs, owner, upload, remove } = library;
  const name = 'report'.repeat(24) + '.txt';
  const first = docs.write(owner, null, { ...stamp(), title: '初稿', uploadIds: [upload(name, 'same')] });
  const source = docs.sources.write(owner, null, {
    ...stamp(), title: '原始资料', text: '证据', uploadIds: [upload('另一个名称.txt', 'same')],
  });
  docs.sources.write(owner, source.id, { ...stamp(1), title: '资料改名', text: '补充' });
  remove(docs.write(owner, null, { ...stamp(), title: '已回收', uploadIds: [upload('旧.txt', 'same')] }).id);
  for (let i = 1; i < 30; i++) docs.write(owner, first.id, { ...stamp(i), title: '修订稿 ' + (i + 1) });
  const file = docs.read(owner, first.id).attachments![0]!;
  const cursors: (string | null)[] = [];
  await page.route(url => url.pathname === '/api/v1/attachments/' + file.id + '/uses', route => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get('limit')).toBe('30');
    cursors.push(params.get('after'));
    return cursors.length === 2 ? route.abort() : route.continue();
  });
  await page.goto(url + '/#doc/' + first.id);
  await page.setViewportSize({ width: 360, height: 760 });
  await link(page, '查看「' + name + '」的引用位置').click();
  await expect(page).toHaveURL(url + '/#storage/' + file.id);
  const list = page.getByRole('list', { name: '引用位置' });
  const rows = list.getByRole('listitem');
  await expect(rows).toHaveCount(30);
  await expect(link(page, '初稿 · 文档第 1 版')).toHaveAttribute('href', '#doc/' + first.id + '/revisions/1');
  const snapshot = link(page, '原始资料 · 资料第 1 份快照');
  await expect(snapshot).toHaveAttribute('href', '#source/' + source.id + '/snapshots/1');
  await expect(rows.filter({ has: snapshot })).toContainText('另一个名称.txt');
  const trashed = rows.filter({ hasText: '已回收' });
  await expect(trashed).toContainText('请先恢复文档');
  await expect(trashed.getByRole('link')).toHaveAttribute('href', '#trash');
  await button(page, '加载更多').click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(rows).toHaveCount(30);
  await button(page, '重试').click();
  await expect(rows).toHaveCount(33);
  expect(cursors).toEqual([null, '30', '30']);
  await expect(rows.last()).toContainText('当前版本');
  await expect(button(page, '加载更多')).toHaveCount(0);
  await snapshot.click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('原始资料');
  await link(page, '查看「另一个名称.txt」的引用位置').click();
  await expect(rows).toHaveCount(30);
  await page.getByLabel('语言').selectOption('en');
  await button(page, 'Dark').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Where used');
  await expect(page.getByRole('article')).toContainText('Restore the document first');
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
});

test('where used never combines current and historical states from different library generations', async ({ page, library }) => {
  const { url, docs, owner, upload } = library;
  const first = docs.write(owner, null, { ...stamp(), title: '初版', uploadIds: [upload('first.txt', 'same')] });
  const shared = docs.write(owner, null, { ...stamp(), title: '副本', uploadIds: [upload('copy.txt', 'same')] });
  for (let i = 1; i < 30; i++) docs.write(owner, shared.id, { ...stamp(i), title: '副本 ' + (i + 1) });
  const other = docs.write(owner, null, { ...stamp(), title: '独立记录', uploadIds: [upload('other.txt', 'other')] });
  await page.goto(url + '/#storage/' + first.attachments![0]!.id);
  const list = page.getByRole('list', { name: '引用位置' });
  const rows = list.getByRole('listitem');
  const more = button(page, '加载更多');
  await expect(rows).toHaveCount(30);
  await expect(rows.first()).toContainText('当前版本');

  docs.write(owner, first.id, { ...stamp(1), title: '修订版' });
  await more.click();
  const warning = page.getByRole('article').getByRole('alert');
  await expect(warning).toContainText('翻页期间文档或资料已更新');
  await expect(list).toHaveCount(0);
  await expect(more).toHaveCount(0);
  await button(page, '刷新').click();
  await expect(rows).toHaveCount(30);
  await expect(rows.first()).toContainText('历史版本');
  await more.click();
  await expect(rows).toHaveCount(32);
  await expect(rows.last()).toContainText('修订版');
  await expect(rows.last()).toContainText('当前版本');

  await page.goto(url + '/#storage/' + other.attachments![0]!.id);
  await expect(rows).toHaveCount(1);
  await expect(list).toContainText('other.txt');
  await expect(warning).toHaveCount(0);
});

test('unavailable attachment and session expiry leave no old locations on screen', async ({ page, context, library }) => {
  const { url, docs, owner, upload } = library;
  const doc = docs.write(owner, null, { ...stamp(), title: '临时文档', uploadIds: [upload('附件.txt', 'file')] });
  const file = docs.read(owner, doc.id).attachments![0]!;
  await page.goto(url + '/#storage/' + file.id);
  const list = page.getByRole('list', { name: '引用位置' });
  await expect(list).toContainText('附件.txt');
  await page.goto(url + '/#storage/' + randomUUID());
  await expect(page.getByRole('alert')).toContainText('找不到此附件');
  await expect(list).toHaveCount(0);
  await context.clearCookies();
  await button(page, '重试').click();
  await expect(button(page, '登录')).toBeVisible();
  await expect(page.getByRole('article')).toHaveCount(0);
});
