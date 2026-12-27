import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import type { LibraryPage, PageMetadata } from '../../packages/contracts/dist/index.js';
import { Documents, OwnerAuth, type EmbeddingProvider } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Library = {
  url: string;
  docs: Documents;
  owner: string;
  add: (title: string, markdown?: string, parentId?: string, metadata?: PageMetadata) => LibraryPage;
};
const test = base.extend<{ library: Library; model: EmbeddingProvider | undefined }>({
  model: [undefined, { option: true }],
  library: async ({ context, model }, use) => {
    const storage = openMemoryStorage();
    const app = buildApp({ storage, webRoot: resolve('apps/web/dist'), embedding: model });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const auth = new OwnerAuth(storage.auth);
      const session = await auth.authenticate('setup', {
        code: auth.issueCode('setup'), username: 'tester', password: randomUUID(),
      });
      if (typeof session === 'string') throw new Error('Fixture setup failed');
      await context.addCookies([{ name: 'prism_test_session', value: session.token, url }]);
      const docs = new Documents(storage.documents);
      const owner = storage.auth.owner()!.id;
      const add: Library['add'] = (title, markdown = '', parentId, metadata) => docs.write(owner, null, {
        requestId: randomUUID(), baseVersion: 0, title, markdown, parentId, ...metadata,
      });
      await use({ url, docs, owner, add });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const query = (page: Page) => page.getByRole('searchbox', { name: '搜索关键词' });
const results = (page: Page) => page.getByRole('region', { name: '搜索结果' });
const rows = (page: Page) => results(page).getByRole('listitem');

test('same-title results preserve path, revision and paragraph without using the URL for keywords', async ({ page, library }) => {
  const { add, docs, owner, url } = library;
  const text = '首次离线启动 AtlasFix 成功。';
  const first = add('安装复盘', '## 环境\n\n' + text, add('项目甲').id);
  add(first.title, '另一条离线记录 AtlasFix。', add('项目乙').id);
  add('只有一个关键词', 'AtlasFix');
  const anchor = docs.references(owner, first.id).anchors.find(item => item.label === text)!.id;
  const urls: string[] = [];
  page.on('request', request => urls.push(request.url()));
  await page.goto(url);
  await page.getByRole('link', { name: '全局搜索' }).click();
  await query(page).fill('离线 AtlasFix');
  await page.getByLabel('结合本机语义搜索').check();
  const pending = page.waitForRequest('**/api/v1/search');
  await query(page).press('Enter');
  const request = await pending;
  expect(request.method()).toBe('POST');
  expect(request.postDataJSON()).toMatchObject({ query: '离线 AtlasFix', mode: 'hybrid' });
  await expect(rows(page)).toHaveCount(2);
  await expect(results(page)).toContainText('本机语义搜索未启用，已显示全文结果');
  const hit = rows(page).filter({ hasText: '项目甲' });
  await expect(hit).toContainText('正文');
  await expect(hit.getByRole('link', { name: /第 1 版.*定位段落/ })).toBeVisible();
  await expect(hit.locator('mark')).toHaveText(['离线', 'AtlasFix']);
  await expect(rows(page).filter({ hasText: '项目乙' })).toBeVisible();
  await expect(page).toHaveURL(url + '/#search');
  docs.write(owner, first.id, { requestId: randomUUID(), baseVersion: 1, markdown: '新内容' });
  await hit.getByRole('heading', { name: first.title }).click();
  await expect(page).toHaveURL(url + '/#doc/' + first.id + '/revisions/1/anchors/' + anchor);
  await expect(page.locator('article .markdown mark[data-prism-anchor]')).toHaveText(text);
  await page.goBack();
  await expect(query(page)).toHaveValue('离线 AtlasFix');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('项目乙');
  expect(urls.some(value => value.includes('AtlasFix'))).toBe(false);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain('AtlasFix');
});

test('document scope, tag and exact properties distinguish states and pause for sources', async ({ page, library }) => {
  const { add, docs, owner, url } = library;
  const root = add('开发机');
  const data: PageMetadata = { tags: ['复核'], properties: [{ name: '平台', state: 'value', value: 'macOS' }] };
  add('符合条件', '', root.id, data);
  add('其他父级', '', add('测试机').id, data);
  add('其他标签', '', root.id, { ...data, tags: ['完成'] });
  add('只有前缀', '', root.id, { ...data, properties: [{ name: '平台', state: 'value', value: 'macOS 12' }] });
  for (const state of ['unset', 'unverified', 'not_applicable'] as const) {
    add(state, '', root.id, { ...data, properties: [{ name: '平台', state }] });
  }
  docs.sources.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title: '说明书', text: '公开摘要' });
  await page.goto(url + '/#search');
  await button(page, '筛选条件').click();
  await button(page, '选择文档范围').click();
  const picker = page.getByRole('dialog', { name: '选择文档范围' });
  await picker.getByLabel('按关键词查找条目').fill(root.title);
  await picker.getByRole('button', { name: /开发机/ }).click();
  await page.getByLabel('标签', { exact: true }).fill('复核');
  await page.getByLabel('属性名称').fill('平台');
  await page.getByLabel('属性值').fill('macOS');
  await button(page, '搜索').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('符合条件');
  await expect(rows(page)).toContainText('属性');
  for (const state of ['unset', 'unverified', 'not_applicable']) {
    await page.getByLabel('属性状态').selectOption(state);
    await expect(page.getByLabel('属性值')).toBeDisabled();
    await button(page, '搜索').click();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).getByRole('heading')).toHaveText(state);
  }
  await page.getByRole('group', { name: '结果类型' }).getByRole('button', { name: '资料' }).click();
  await expect(page.getByLabel('属性名称')).toBeDisabled();
  await button(page, '搜索').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('说明书');
  await button(page, '重置').click();
  await button(page, '搜索').click();
  await expect(rows(page)).toHaveCount(10);
});

test('document and source shortcuts follow both link directions and pin the matched snapshot', async ({ page, library }) => {
  const { add, docs, owner, url } = library;
  const destination = add('出链目标');
  const note = add('主记录', '[目标](#doc/' + destination.id + ')');
  add('反向链接方', '[原始](#doc/' + note.id + ')');
  add('普通子页', '', note.id);
  const receipt = docs.sources.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, title: '数据手册', text: '初版说明', documentId: note.id, documentVersion: 1,
  });
  await page.goto(url + '/#doc/' + note.id);
  await page.getByRole('link', { name: '关联搜索' }).click();
  await expect(page).toHaveURL(url + '/#search/document/' + note.id);
  await expect(rows(page)).toHaveCount(3);
  await expect(results(page)).toContainText('出链目标');
  await expect(results(page)).toContainText('反向链接方');
  docs.sources.write(owner, receipt.id, {
    requestId: randomUUID(), baseVersion: 1, title: '数据手册', text: '新版说明',
  });
  await results(page).getByRole('heading', { name: '数据手册' }).click();
  await expect(page).toHaveURL(url + '/#source/' + receipt.id + '/snapshots/1');
  await expect(page.getByRole('heading', { level: 1, name: '数据手册' })).toBeVisible();
  await expect(page.locator('article section')).toContainText(['初版说明']);
  await page.goBack();
  await rows(page).filter({ hasText: '新版说明' }).getByRole('link', { name: '打开最新版' }).click();
  await page.getByRole('link', { name: '关联搜索' }).click();
  await expect(page).toHaveURL(url + '/#search/source/' + receipt.id);
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText(note.title);
  await button(page, '重置').click();
  await button(page, '筛选条件').click();
  await button(page, '选择关联对象').click();
  const picker = page.getByRole('dialog', { name: '选择关联对象' });
  await picker.getByRole('button', { name: /数据手册/ }).click();
  await button(page, '搜索').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText(note.title);
  await expect(page).toHaveURL(url + '/#search');
});

test('a failed search can retry and a changed cursor clears stale results before restarting', async ({ page, library }) => {
  const { add, url } = library;
  for (let i = 0; i < 21; i++) add('批次 ' + i);
  await page.goto(url + '/#search');
  await page.route('**/api/v1/search', route => route.abort(), { times: 1 });
  await query(page).fill('批次');
  await button(page, '搜索').click();
  await expect(results(page).getByRole('alert')).toContainText('未能完成搜索');
  await button(page, '重试').click();
  await expect(rows(page)).toHaveCount(20);
  add('批次补录');
  await results(page).getByRole('button', { name: '加载更多' }).click();
  await expect(results(page).getByRole('alert')).toContainText('搜索结果已变化');
  await expect(rows(page)).toHaveCount(0);
  await button(page, '重新搜索').click();
  await expect(rows(page)).toHaveCount(20);
  await results(page).getByRole('button', { name: '加载更多' }).click();
  await expect(rows(page)).toHaveCount(22);
  await expect(results(page)).toContainText('批次补录');
  await expect(results(page).getByRole('button', { name: '加载更多' })).toHaveCount(0);
});

test('a search leaves drafts private and usable across narrow dark English navigation', async ({ page, library }) => {
  const { add, docs, owner, url } = library;
  const note = add('工作记录', '仅包含已发布内容。' + 'a'.repeat(150));
  await page.goto(url + '/#doc/' + note.id);
  await button(page, '编辑').click();
  await button(page, 'Markdown 源码').click();
  await page.getByLabel('文档正文').fill('未提交草稿');
  await page.getByRole('link', { name: '全局搜索' }).click();
  await query(page).fill('未提交草稿');
  await query(page).press('Enter');
  await expect(results(page)).toContainText('没有匹配的结果');
  await page.setViewportSize({ width: 360, height: 720 });
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await button(page, 'Filters').click();
  await page.getByLabel('Search terms').fill('已发布');
  await button(page, 'Search').click();
  await expect(page.getByRole('region', { name: 'Search results' })).toContainText('Results · 1');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByLabel('Language').selectOption('zh');
  await page.locator('nav section').getByRole('link', { name: note.title }).click();
  await button(page, 'Markdown 源码').click();
  await expect(page.getByLabel('文档正文')).toHaveValue('未提交草稿');
  expect(docs.read(owner, note.id)).toEqual(note);
});

test.describe('local model', () => {
  test.use({ model: {
    key: 'synthetic',
    async embed(inputs) {
      if (inputs.includes('故障')) throw new Error('synthetic failure');
      return inputs.map(text => /猫|喵/.test(text) ? [1, 0] : [0, 1]);
    },
  } });
  test('load more keeps all 56 distinct hits as the local index fills', async ({ page, library }) => {
    const { add, url } = library;
    const ids = Array.from({ length: 56 }, (_, i) => add('Atlas ' + i, 'Case ' + i).id);
    await page.goto(url + '/#search');
    await query(page).fill('Atlas');
    await page.getByLabel('结合本机语义搜索').check();
    await button(page, '搜索').click();
    await expect(results(page)).toContainText('部分内容尚无可用的语义索引');
    await expect(rows(page)).toHaveCount(20);
    const more = results(page).getByRole('button', { name: '加载更多' });
    await more.click();
    await expect(rows(page)).toHaveCount(40);
    await more.click();
    await expect(rows(page)).toHaveCount(ids.length);
    const links = await rows(page).getByRole('link', { name: '打开最新版' }).evaluateAll(
      items => items.map(link => link.getAttribute('href')).sort());
    expect(links).toEqual(ids.map(id => '#doc/' + id).sort());
    await expect(more).toHaveCount(0);
    await button(page, '搜索').click();
    await expect(results(page)).toContainText('已结合全文和本机语义搜索');
  });

  test('semantic matches are opt-in and model failure leaves text results', async ({ page, library }) => {
    const { add, url } = library;
    add('动物', '喵喵叫');
    add('故障排查');
    await page.goto(url + '/#search');
    await query(page).fill('猫');
    await button(page, '搜索').click();
    await expect(results(page)).toContainText('没有匹配的结果');
    await page.getByLabel('结合本机语义搜索').check();
    await button(page, '搜索').click();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText('喵喵叫');
    await expect(rows(page)).toContainText('语义匹配');
    await expect(results(page)).toContainText('已结合全文和本机语义搜索');
    add('变更日志', Array.from({ length: 120 }, (_, i) => '更新条目 ' + i).join('\n\n'));
    await button(page, '搜索').click();
    await expect(results(page)).toContainText('部分内容尚无可用的语义索引');
    await expect(rows(page)).toContainText('喵喵叫');
    await query(page).fill('故障');
    await button(page, '搜索').click();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page)).toContainText('故障排查');
    await expect(results(page)).toContainText('本机语义服务暂不可用，已显示全文结果');
  });
});
