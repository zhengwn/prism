import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import { sourceLimits } from '../../packages/contracts/dist/index.js';
import { Agents, Documents, OwnerAuth, type AgentSession } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Library = {
  url: string; docs: Documents; owner: string; writer: AgentSession; atlas: string; boreal: string; sourceId: string;
};

const stamp = (baseVersion = 0) => ({ requestId: randomUUID(), baseVersion });
const locator = '第 12 页';
const quote = '仅在测试机 A 上完成升级。';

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
      const agents = new Agents(storage.agents);
      const atlas = docs.write(owner, null, { ...stamp(), title: 'Atlas', markdown: '原始文档' }).id;
      const boreal = docs.write(owner, null, { ...stamp(), title: 'Boreal' }).id;
      const writer = agents.authenticate(agents.create(owner, { name: '协作者', rootId: atlas, access: 'write' }).apiKey);
      const sourceId = docs.sources.write(owner, null, {
        ...stamp(), documentId: atlas, documentVersion: 1, title: '测试记录 17', author: '实验组',
        text: '提交复核。' + quote + '\n<img src="https://example.invalid/never">',
      }).id;
      docs.sources.write(owner, sourceId, { ...stamp(1), title: '补测报告', text: '第二版追补内容' });
      await use({ url, docs, owner, writer, atlas, boreal, sourceId });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const panel = (page: Page) => page.getByRole('region', { name: '资料与附件' });
const focus = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));
const quoteBox = (page: Page) => panel(page).getByRole('textbox', { name: /原文摘录/ });
const locationBox = (page: Page) => panel(page).getByRole('textbox', { name: /原文位置/ });

async function prepare(page: Page, library: Library) {
  await page.goto(library.url + '/#doc/' + library.atlas);
  await button(page, '引用快照').click();
  await expect(panel(page)).toContainText('第二版追补内容');
  await panel(page).getByRole('spinbutton', { name: '快照编号' }).fill('1');
  await expect(panel(page)).toContainText(quote);
  await locationBox(page).fill(locator);
  await quoteBox(page).fill(quote);
}

test('multi-line quotes use the original snapshot line endings, preserve exact matching and flag ambiguity', async ({ page, library }) => {
  const { docs, owner, url, atlas, sourceId } = library;
  const original = '第一行\r\n第二行\r第三行\n第四行';
  const long = 'a'.repeat(1998) + '\r\nb';
  docs.sources.write(owner, sourceId, {
    ...stamp(2), title: '记录', text: '说明🌐\r\n' + original + '\r\n第一行\n第二行\n' + long,
  });
  await page.goto(url + '/#doc/' + atlas);
  await button(page, '引用快照').click();
  await expect(panel(page)).toContainText('说明🌐');
  await locationBox(page).fill(locator);
  await quoteBox(page).fill(long);
  await expect(panel(page).getByRole('alert')).toContainText('超过 2000');
  await expect(button(page, '保存引文')).toBeDisabled();
  await quoteBox(page).fill('第一行\n 第二行');
  await expect(button(page, '保存引文')).toBeDisabled();
  await quoteBox(page).fill(original);
  await expect(quoteBox(page)).toHaveValue('第一行\n第二行\n第三行\n第四行');
  await button(page, '保存引文').click();
  await button(page, '核对原文').click();
  await expect(page.getByRole('dialog').locator('mark')).toHaveText(original);
  expect(docs.read(owner, atlas).citations).toEqual([{ sourceId, snapshot: 3, locator, quote: original }]);
  await page.keyboard.press('Escape');
  await button(page, '引用快照').click();
  await locationBox(page).fill(locator);
  await quoteBox(page).fill('第一行\n第二行');
  await button(page, '保存引文').click();
  await expect(button(page, '核对原文')).toHaveCount(2);
  await button(page, '核对原文').last().click();
  await expect(page.getByRole('dialog')).toContainText('无法在这份快照中唯一定位摘录');
  await expect(page.getByRole('dialog').locator('mark')).toHaveCount(0);
});

test('editing a detached citation across snapshots preserves the new snapshot’s exact line endings', async ({ page, library }) => {
  const { docs, owner, url, atlas } = library;
  const first = '第一行\r\n第二行\r第三行';
  const next = '第一行\n第二行\r\n第三行';
  const source = docs.sources.write(owner, null, { ...stamp(), title: '原件', text: first });
  const old = { sourceId: source.id, snapshot: 1, locator, quote: first };
  docs.write(owner, atlas, { ...stamp(1), citation: old });
  docs.sources.write(owner, source.id, { ...stamp(1), title: '变更换行', text: '🌐\r\n' + next });
  await page.goto(url + '/#doc/' + atlas);
  await button(page, '修订第 1 条引文「' + locator + '」').click();
  await expect(quoteBox(page)).toHaveValue('第一行\n第二行\n第三行');
  await panel(page).getByRole('spinbutton').fill('2');
  await expect(panel(page)).toContainText('变更换行');
  await button(page, '保存引文修订').click();
  await expect(locationBox(page)).toHaveCount(0);
  expect(docs.read(owner, atlas).citations).toEqual([{ ...old, snapshot: 2, quote: next }]);
  expect(docs.revision(owner, atlas, '2').citations).toEqual([old]);
});

test('an exact quote at the length limit takes precedence over an earlier CRLF spelling', async ({ page, library }) => {
  const { docs, owner, url, atlas, sourceId } = library;
  const exact = 'x'.repeat(1998) + '\ny';
  docs.sources.write(owner, sourceId, {
    ...stamp(2), title: 'Mixed endings', text: exact.replace('\n', '\r\n') + '\n\n' + exact,
  });
  await page.goto(url + '/#doc/' + atlas);
  await button(page, '引用快照').click();
  await locationBox(page).fill(locator);
  await quoteBox(page).fill(exact);
  await expect(button(page, '保存引文')).toBeEnabled();
  await button(page, '保存引文').click();
  await button(page, '核对原文').click();
  expect(docs.read(owner, atlas).citations).toEqual([{ sourceId, snapshot: 3, locator, quote: exact }]);
  await expect(page.getByRole('dialog')).toContainText('无法在这份快照中唯一定位摘录');
});

test('a concurrent agent edit preserves the pinned excerpt and requires review before continuing', async ({ page, library }) => {
  const { url, docs, owner, atlas, writer, sourceId } = library;
  await prepare(page, library);
  page.once('dialog', dialog => dialog.dismiss());
  await page.getByRole('link', { name: '全局搜索', exact: true }).click();
  await expect(page).toHaveURL(url + '/#doc/' + atlas);
  docs.write(writer, atlas, { ...stamp(1), append: '新增验证边界' });
  await focus(page);
  await expect(panel(page).getByRole('alert')).toContainText('操作基于第 1 版，当前为第 2 版');
  await expect(button(page, '保存引文')).toBeDisabled();
  await expect(locationBox(page)).toHaveValue(locator);
  await expect(quoteBox(page)).toHaveValue(quote);
  await panel(page).getByText('核对当前正文').click();
  await expect(panel(page).locator('pre')).toContainText('新增验证边界');
  await button(page, '已核对，基于当前版本继续').click();
  await button(page, '保存引文').click();
  await expect(button(page, '核对原文')).toBeVisible();
  expect(docs.read(owner, atlas)).toMatchObject({
    version: 3, markdown: '原始文档新增验证边界', citations: [{ sourceId, snapshot: 1, locator, quote }],
  });
});

test('a revision between the document and source reads triggers an automatic refresh', async ({ page, library }) => {
  const { atlas, docs, owner, url } = library;
  await page.route(url + '/api/v1/documents/' + atlas + '/sources', async route => {
    docs.write(owner, atlas, { ...stamp(1), markdown: '更新后的正文' });
    await route.continue();
  }, { times: 1 });
  await page.goto(url + '/#doc/' + atlas);
  await expect(page.getByRole('article')).toContainText('更新后的正文');
  await expect(button(page, '添加文档附件')).toBeEnabled();
  await expect(button(page, '关联已有资料')).toBeEnabled();
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
});

test('repeated source revision drift stops after one refresh and leaves a manual retry', async ({ page, library }) => {
  const { atlas, url } = library;
  const endpoint = url + '/api/v1/documents/' + atlas + '/sources';
  let reads = 0;
  await page.route(endpoint, async route => {
    reads++;
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), baseVersion: 2 } });
  });
  await page.goto(url + '/#doc/' + atlas);
  await expect(panel(page).getByRole('alert')).toContainText('文档或关联已变化');
  await expect(button(page, '添加文档附件')).toBeDisabled();
  const source = panel(page).getByRole('link', { name: '补测报告' });
  await expect(source).toHaveCount(0);
  expect(reads).toBe(2);
  await page.unroute(endpoint);
  await panel(page).getByRole('button', { name: '重试' }).click();
  await expect(button(page, '添加文档附件')).toBeEnabled();
  await expect(source).toBeVisible();
  await expect(panel(page).getByRole('alert')).toHaveCount(0);
});

test('citation usage reaches the limit without blocking other evidence operations', async ({ page, library }) => {
  const { atlas, docs, owner, sourceId, url } = library;
  const limit = sourceLimits.citations;
  for (let version = 1; version < limit; version++) {
    docs.write(owner, atlas, { ...stamp(version), citation: { sourceId, snapshot: 1, locator: '记录 ' + version } });
  }
  await page.goto(url + '/#doc/' + atlas);
  await expect(panel(page)).toContainText((limit - 1) + ' / ' + limit);
  await button(page, '引用快照').click();
  await locationBox(page).fill(locator);
  await button(page, '保存引文').click();
  await expect(panel(page)).toContainText('已达上限');
  await expect(button(page, '引用快照')).toBeDisabled();
  await expect(button(page, '关联已有资料')).toBeEnabled();
  await expect(button(page, '添加文档附件')).toBeEnabled();
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 760 });
  await expect(page.getByText(/Limit reached/)).toContainText(limit + ' / ' + limit);
  await expect(button(page, 'Cite snapshot')).toBeDisabled();
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  expect(docs.read(owner, atlas).citations).toHaveLength(limit);
  await button(page, 'Edit citation 1 “记录 1”').click();
  await page.getByRole('spinbutton').fill('2');
  await button(page, 'Save citation changes').click();
  await expect(button(page, 'Edit citation 1 “记录 1”')).toBeEnabled();
  expect(docs.read(owner, atlas).citations![0]?.snapshot).toBe(2);
  page.once('dialog', dialog => dialog.accept());
  await button(page, 'Remove citation 1 “记录 1”').click();
  await expect(button(page, 'Cite snapshot')).toBeEnabled();
  expect(docs.read(owner, atlas).citations).toHaveLength(limit - 1);
  expect(docs.read(owner, atlas).citations![0]?.locator).toBe('记录 2');
});

test('document file replacement requires a new selection after a conflict and preserves both historical downloads', async ({ page, library }) => {
  const { docs, owner, url, atlas, writer } = library;
  const file = docs.attachments.upload(owner, { id: randomUUID(), name: '原件.txt', size: 1, offset: 0 }, Buffer.from('A'));
  docs.write(owner, atlas, { ...stamp(1), uploadIds: [file.id] });
  await page.goto(url + '/#doc/' + atlas);
  const replace = button(page, '替换附件「原件.txt」');
  await replace.click();
  const choose = () => panel(page).locator('input[type=file]').setInputFiles({
    name: '修订.txt', mimeType: 'text/plain', buffer: Buffer.from('B'),
  });
  await choose();
  docs.write(writer, atlas, { ...stamp(2), append: '更新' });
  await button(page, '替换附件').click();
  await expect(panel(page).getByRole('alert')).toContainText('重新载入会清空当前输入');
  await panel(page).getByRole('button', { name: '重新载入' }).click();
  await expect(replace).toBeEnabled();
  await replace.click();
  await choose();
  await button(page, '替换附件').click();
  const remove = button(page, '移除附件「修订.txt」');
  await expect(remove).toBeEnabled();
  page.once('dialog', dialog => dialog.dismiss());
  await remove.click();
  expect(docs.read(owner, atlas).version).toBe(4);
  page.once('dialog', dialog => dialog.accept());
  await remove.click();
  await expect(remove).toHaveCount(0);
  expect(docs.read(owner, atlas)).not.toHaveProperty('attachments');
  for (const [version, name] of [[2, '原件.txt'], [4, '修订.txt']] as const) {
    await page.goto(url + '/#doc/' + atlas + '/revisions/' + version);
    await expect(button(page, '下载「' + name + '」')).toBeVisible();
    await expect(button(page, '移除附件「' + name + '」')).toHaveCount(0);
  }
});

test('a concurrent upload explains the file limit and same-name files remain individually actionable', async ({ page, library }) => {
  const { docs, owner, url, atlas } = library;
  await page.goto(url + '/#doc/' + atlas);
  await button(page, '添加文档附件').click();
  await panel(page).getByLabel('选择附件').setInputFiles({
    name: '备选.txt', mimeType: 'text/plain', buffer: Buffer.from('other'),
  });
  const uploadIds = Array.from({ length: sourceLimits.files }, (_, index) => docs.attachments.upload(owner, {
    id: randomUUID(), name: '记录.txt', size: 1, offset: 0,
  }, Buffer.from([index])).id);
  const current = docs.write(owner, atlas, { ...stamp(1), uploadIds });
  await focus(page);
  await button(page, '已核对，基于当前版本继续').click();
  await expect(panel(page).getByRole('alert')).toContainText('附件总数超过 ' + sourceLimits.files);
  await expect(button(page, '保存文档附件')).toBeDisabled();
  await panel(page).getByRole('button', { name: '取消', exact: true }).click();
  await expect(panel(page)).toContainText('本版已有 ' + sourceLimits.files + ' 个附件');
  await button(page, '替换附件「记录.txt · #2」').click();
  await expect(panel(page)).toContainText('选择一个文件替换「记录.txt · #2」');
  await panel(page).getByRole('button', { name: '取消', exact: true }).click();
  let message = '';
  page.once('dialog', async dialog => {
    message = dialog.message();
    await dialog.accept();
  });
  await button(page, '移除附件「记录.txt · #2」').click();
  await expect(button(page, '添加文档附件')).toBeEnabled();
  expect(message).toContain('记录.txt · #2');
  expect(docs.read(owner, atlas).attachments).toEqual(current.attachments!.filter((_, i) => i !== 1));
});

test('failed background loads cannot hide an uncertain result or replace a retry after a newer revision', async ({ page, library }) => {
  const { url, docs, owner, atlas, writer } = library;
  const endpoint = url + '/api/v1/documents/' + atlas;
  const changes: (string | null)[] = [];
  await prepare(page, library);
  await page.route(endpoint, async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    changes.push(route.request().postData());
    if (changes.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await button(page, '保存引文').click();
  await expect(button(page, '重试保存')).toBeVisible();
  await page.route(endpoint + '/sources', route => route.abort());
  docs.write(writer, atlas, { ...stamp(2), append: '另一作者随后提交' });
  await focus(page);
  await expect(page.locator('article')).toContainText('另一作者随后提交');
  await expect(quoteBox(page)).toHaveValue(quote);
  await expect(button(page, '保存引文')).toBeDisabled();
  await page.unroute(endpoint + '/sources');
  await button(page, '重试保存').click();
  await expect(quoteBox(page)).toHaveCount(0);
  expect(changes).toHaveLength(2);
  expect(changes[0]).toBe(changes[1]);
  expect(docs.read(owner, atlas).version).toBe(3);
  expect(docs.read(owner, atlas).citations).toHaveLength(1);
});

test('an upload survives a focus refresh and repeats the binding without uploading a second file', async ({ page, library }) => {
  const { url, atlas, docs, owner } = library;
  const endpoint = url + '/api/v1/documents/' + atlas;
  const changes: (string | null)[] = [];
  let unlock!: () => void;
  const gate = new Promise<void>(resolve => { unlock = resolve; });
  let chunks = 0;
  await page.route('**/api/v1/uploads/**', async route => {
    chunks++;
    await gate;
    await route.continue();
  });
  await page.route(endpoint, async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    changes.push(route.request().postData());
    if (changes.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await page.goto(url + '/#doc/' + atlas);
  await button(page, '添加文档附件').click();
  await panel(page).getByLabel('选择附件').setInputFiles({
    name: 'evidence.txt', mimeType: 'text/plain', buffer: Buffer.from('sample'),
  });
  await button(page, '保存文档附件').click();
  try {
    await expect.poll(() => chunks).toBe(1);
    const reload = page.waitForResponse(endpoint + '/sources');
    await focus(page);
    await reload;
    await expect(button(page, '编辑')).toBeDisabled();
    await expect(button(page, '保存文档附件')).toBeDisabled();
  } finally {
    unlock();
  }
  await expect(button(page, '重试保存')).toBeVisible();
  await focus(page);
  await expect(button(page, '下载「evidence.txt」')).toBeVisible();
  await button(page, '重试保存').click();
  await expect(button(page, '重试保存')).toHaveCount(0);
  expect(changes).toHaveLength(2);
  expect(changes[0]).toBe(changes[1]);
  expect(chunks).toBe(1);
  expect(docs.read(owner, atlas).version).toBe(2);
  expect(docs.read(owner, atlas).attachments).toHaveLength(1);
});

test('an attachment stays available after a real version conflict and a second review', async ({ page, library }) => {
  const { url, atlas, writer, docs, owner } = library;
  await page.goto(url + '/#doc/' + atlas);
  await button(page, '添加文档附件').click();
  await panel(page).getByLabel('选择附件').setInputFiles({
    name: 'retained.txt', mimeType: 'text/plain', buffer: Buffer.from('attachment'),
  });
  docs.write(writer, atlas, { ...stamp(1), append: '补充文字' });
  await button(page, '保存文档附件').click();
  await expect(button(page, '已核对，基于当前版本继续')).toBeVisible();
  await expect(panel(page)).toContainText('retained.txt');
  await button(page, '已核对，基于当前版本继续').click();
  await button(page, '保存文档附件').click();
  await expect(button(page, '下载「retained.txt」')).toBeVisible();
  expect(docs.read(owner, atlas)).toMatchObject({ version: 3, markdown: '原始文档补充文字' });
});

test('temporary trash and restore in another tab do not drop unfinished evidence', async ({ page, library }) => {
  const { atlas, docs, owner } = library;
  function apply(operation: 'trash' | 'restore') {
    const { baseVersion, sourceVersion, treeVersion, previewToken } = docs.trash.preview(owner, atlas, operation);
    docs.trash.apply(owner, atlas, { ...stamp(baseVersion), sourceVersion, treeVersion, previewToken, operation });
  }
  await prepare(page, library);
  apply('trash');
  await focus(page);
  await expect(page.getByRole('alert')).toContainText('未完成的资料操作保留在此标签页');
  apply('restore');
  await button(page, '重试').click();
  await expect(quoteBox(page)).toHaveValue(quote);
  await expect(locationBox(page)).toHaveValue(locator);
  await button(page, '保存引文').click();
  await expect(button(page, '核对原文')).toBeVisible();
  expect(docs.read(owner, atlas).citations).toHaveLength(1);
});

test('a background edit cannot silently switch an open citation preview to another excerpt', async ({ page, library }) => {
  const { docs, owner, atlas, sourceId, url } = library;
  const original = { sourceId, snapshot: 1, locator, quote };
  docs.write(owner, atlas, { ...stamp(1), citation: original });
  await page.goto(url + '/#doc/' + atlas);
  await button(page, '核对原文').click();
  const dialog = page.getByRole('dialog', { name: '核对原文' });
  await expect(dialog.locator('mark')).toHaveText(quote);
  const updated = { ...original, locator: '第 1 行', quote: '提交复核。' };
  docs.write(owner, atlas, { ...stamp(2), removeCitation: { index: 0, expected: original }, citation: updated });
  await focus(page);
  await expect(dialog.getByRole('alert')).toContainText('仍显示打开时的引文');
  await expect(dialog.locator('mark')).toHaveText(quote);
  await page.keyboard.press('Escape');
  await button(page, '核对原文').click();
  await expect(dialog.locator('mark')).toHaveText(updated.quote);
});

test('in-place verification loads only the fixed snapshot, labels current links and restores focus', async ({ page, library }) => {
  const { url, atlas, boreal, writer, sourceId, docs, owner } = library;
  docs.write(writer, atlas, { ...stamp(1), citation: { sourceId, snapshot: 1, locator, quote } });
  for (const [id, linked] of [[atlas, false], [boreal, true]] as const) {
    const { baseVersion, sourceVersion } = docs.sources.linked(owner, id);
    docs.sources.associate(owner, id, { ...stamp(baseVersion), sourceId, sourceVersion, linked });
  }
  const external: string[] = [];
  const reads: string[] = [];
  await page.route('https://example.invalid/**', route => {
    external.push(route.request().url());
    return route.abort();
  });
  await page.route('**/api/v1/sources/' + sourceId + '*', route => {
    reads.push(route.request().url());
    if (reads.length === 1) return route.fulfill({ status: 404, json: { error: 'missing' } });
    return route.continue();
  });
  const link = url + '/#doc/' + atlas + '/revisions/2';
  await page.goto(link);
  const trigger = button(page, '核对原文');
  await expect(trigger).toBeVisible();
  expect(reads).toHaveLength(0);
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '核对原文' });
  await expect(dialog.getByRole('alert')).toContainText('无法读取指定快照');
  await dialog.getByRole('button', { name: '重试' }).click();
  await expect(dialog).toContainText('测试记录 17');
  await expect(dialog).toContainText('实验组');
  await expect(dialog).toContainText('当前关联文档 · Boreal');
  await expect(dialog.locator('mark')).toHaveText(quote);
  await expect(dialog.locator('img')).toHaveCount(0);
  await expect(dialog).not.toContainText('第二版追补内容');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(page).toHaveURL(link);
  expect(external).toHaveLength(0);
  expect(reads).toEqual(Array(2).fill(url + '/api/v1/sources/' + sourceId + '?version=1'));
  await page.getByRole('button', { name: '比较版本', exact: true }).click();
  await page.getByRole('region', { name: '版本差异' }).getByRole('button', { name: '核对原文' }).click();
  await expect(dialog).toContainText('测试记录 17');
});

test('narrow navigation keeps a large tree out of the reading column and supports keyboard return', async ({ page, library }) => {
  const { docs, owner, url, atlas, sourceId } = library;
  for (let i = 1; i <= 54; i++) docs.write(owner, null, { ...stamp(), title: '节点' + i, markdown: '节点正文 ' + i });
  docs.write(owner, atlas, { ...stamp(1), citation: { sourceId, snapshot: 1, locator, quote } });
  await page.setViewportSize({ width: 360, height: 760 });
  await page.goto(url + '/#doc/' + atlas);
  await expect(page.getByRole('heading', { name: 'Atlas' })).toBeInViewport();
  await button(page, '展开导航').click();
  const nav = page.getByRole('navigation', { name: '我的知识库' });
  await nav.getByRole('button', { name: '加载更多' }).click();
  await nav.getByRole('link', { name: '节点54', exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(button(page, '展开导航')).toBeFocused();
  await expect(nav).toHaveCount(0);
  await button(page, '展开导航').click();
  await nav.getByRole('link', { name: '节点54', exact: true }).click();
  await expect(page.getByText('节点正文 54', { exact: true })).toBeInViewport();
  await expect(nav).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole('heading', { name: 'Atlas' })).toBeInViewport();
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await button(page, 'Check source').click();
  const dialog = page.getByRole('dialog', { name: 'Check source' });
  await expect(dialog).toContainText('测试记录 17');
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await button(page, 'Close source').click();
  await expect(button(page, 'Check source')).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
