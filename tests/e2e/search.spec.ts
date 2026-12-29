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

test('Chinese fallback explains approximate results, respects filters and lets the reader switch to strict text', async ({ page, library }) => {
  const { add, url } = library;
  const question = '上次安装完打开不了，最后怎么解决的？';
  const body = '新机安装后无法启动，重新打包解决。';
  for (let i = 0; i < 21; i++) add('交付记录 ' + i, body, undefined, { tags: ['复盘'] });
  add('排除记录', body);
  await page.goto(url + '/#search');
  await query(page).fill(question);
  await button(page, '筛选条件').click();
  await page.getByLabel('标签', { exact: true }).fill('复盘');
  await button(page, '搜索').click();
  await expect(rows(page)).toHaveCount(20);
  await expect(results(page)).toContainText('没有找到完整匹配');
  await expect(rows(page).first().locator('mark').first()).toBeVisible();
  await results(page).getByRole('button', { name: '加载更多' }).click();
  await expect(rows(page)).toHaveCount(21);
  await expect(results(page).getByText('近似匹配', { exact: true })).toHaveCount(21);
  await expect(results(page)).not.toContainText('排除记录');
  const hybrid = page.getByLabel('结合本机语义搜索');
  await hybrid.check();
  await page.getByLabel('严格匹配', { exact: true }).check();
  await expect(hybrid).toBeDisabled();
  await expect(hybrid).not.toBeChecked();
  await expect(page.getByRole('search')).toContainText('不使用近似匹配');
  const strict = page.waitForRequest('**/api/v1/search');
  await button(page, '搜索').click();
  expect((await strict).postDataJSON()).toMatchObject({ query: question, tag: '复盘', strict: true, mode: 'text' });
  await expect(results(page)).toContainText('没有匹配的结果');
  await button(page, '重置').click();
  await expect(page.getByLabel('严格匹配', { exact: true })).not.toBeChecked();
  await query(page).fill(question);
  await expect(hybrid).toBeEnabled();
  await button(page, '搜索').click();
  await expect(results(page)).toContainText('找到 22 条结果');
  await page.setViewportSize({ width: 360, height: 760 });
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await expect(page.getByText('Approximate match', { exact: true })).toHaveCount(20);
  await expect(page.getByRole('region', { name: 'Search results' })).toContainText('No full match');
  await page.getByLabel('Strict matching', { exact: true }).check();
  await expect(page.getByLabel('Include local semantic search')).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('a literal match keeps a document marked old after the current one without implying it is an earlier revision', async ({ page, library }) => {
  const { add, url } = library;
  const old = add('参观规则（旧版）', '提前一周预约。');
  const current = add('参观规则（现行）', '提前三天预约。');
  await page.goto(url + '/#search');
  await expect(page.getByRole('article')).toContainText('仅当中文查询');
  await query(page).fill('参观规则');
  await button(page, '搜索').click();
  await expect(rows(page).getByRole('heading')).toHaveText([current.title, old.title]);
  await expect(rows(page).first()).not.toContainText('标有旧版或已废弃');
  await expect(rows(page).last()).toContainText('标有旧版或已废弃');
  await expect(rows(page).last().getByRole('link', { name: '打开最新版' })).toHaveAttribute('href', '#doc/' + old.id);
  await expect(results(page)).not.toContainText('近似匹配');
  await page.setViewportSize({ width: 360, height: 760 });
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await expect(page.getByText('Marked old or retired', { exact: true })).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('overlapping Chinese matches and normalized strict matches highlight the complete original text', async ({ page, library }) => {
  const { add, url } = library;
  add('网络服务端');
  const text = 'ＡＰＩ、api、API 与 ﬃ 模块';
  add('排查资料', text);
  await page.goto(url + '/#search');
  await query(page).fill('服务端怎么处理');
  await button(page, '搜索').click();
  await expect(rows(page)).toContainText('近似匹配');
  await expect(rows(page).locator('mark')).toHaveText(['服务端']);
  await page.getByLabel('严格匹配', { exact: true }).check();
  await expect(results(page)).toHaveCount(0);
  await query(page).fill('API ffi');
  await button(page, '搜索').click();
  await expect(rows(page).locator('mark')).toHaveText(['ＡＰＩ', 'api', 'API', 'ﬃ']);
  await expect(rows(page).locator('p')).toHaveText(text);
  await expect(rows(page)).not.toContainText('近似匹配');
});

test('approximate snippets only highlight the original literal matches and render markup as text', async ({ page, library }) => {
  const { url } = library;
  const snippet = '<img src="/not-an-image"> C++ [内存] .*';
  const item = { kind: 'document', title: '引用', snippet, field: 'body', version: 1 };
  await page.route('**/api/v1/search', route => route.fulfill({ json: {
    expanded: true, next: null, total: 3, semantic: 'ready',
    items: [
      { ...item, id: 'a', matchedTerms: ['C', 'C++', '[内存]', '.*', 'C++', ''] },
      { ...item, id: 'b', matchedTerms: [] },
      { ...item, id: 'c', field: 'semantic' },
    ],
  } }));
  await page.goto(url + '/#search');
  await query(page).fill('内存');
  await page.getByLabel('结合本机语义搜索').check();
  await button(page, '搜索').click();
  await expect(rows(page)).toHaveCount(3);
  await expect(rows(page).first().locator('mark')).toHaveText(['C++', '[内存]', '.*']);
  await expect(rows(page).first().locator('p')).toHaveText(snippet);
  await expect(rows(page).nth(1).locator('mark')).toHaveCount(0);
  await expect(rows(page).nth(1)).toContainText('近似匹配');
  await expect(rows(page).last()).not.toContainText('近似匹配');
  await expect(rows(page).last()).toContainText('语义匹配');
  await expect(results(page).locator('img')).toHaveCount(0);
});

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
  const data: PageMetadata = { tags: ['复核', '平台', 'MACOS'], properties: [{ name: '平台', state: 'value', value: 'macOS' }] };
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
  const scopeRequest = page.waitForRequest(request =>
    request.url().endsWith('/api/v1/search') && request.postDataJSON().query === root.title);
  await picker.getByLabel('按关键词查找条目').fill(root.title);
  expect((await scopeRequest).postDataJSON()).toMatchObject({ strict: true, mode: 'text' });
  await picker.getByRole('button', { name: /开发机/ }).click();
  await page.getByLabel('标签', { exact: true }).fill('复核');
  await page.getByLabel('属性名称').fill('平台');
  await page.getByLabel('属性值').fill('macOS');
  await button(page, '搜索').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('符合条件');
  await expect(rows(page)).toContainText('属性');
  await expect(rows(page).locator('p')).toHaveText('macOS');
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

async function chooseFilter(page: Page, label: '选择文档范围' | '选择关联对象', title: string) {
  await button(page, label).click();
  const picker = page.getByRole('dialog', { name: label });
  await picker.getByRole('button', { name: new RegExp('^' + title) }).click();
}

test('scope and related document titles follow renames on return and same-ID reselection', async ({ page, library }) => {
  const { add, docs, owner, url } = library;
  const root = add('项目甲');
  const related = add('发布说明');
  const child = add('部署复盘', '[原文](#doc/' + related.id + ')', root.id);
  const filters = page.getByRole('search');
  const scope = filters.locator('a[href="#doc/' + root.id + '"]');
  const relation = filters.locator('a[href="#doc/' + related.id + '"]');
  await page.goto(url + '/#search');
  await button(page, '筛选条件').click();
  await chooseFilter(page, '选择文档范围', root.title);
  await chooseFilter(page, '选择关联对象', related.title);
  await button(page, '搜索').click();
  await expect(rows(page).getByRole('heading')).toHaveText(child.title);
  await scope.click();
  await button(page, '编辑').click();
  await page.getByLabel('文档标题').fill('项目乙');
  await button(page, '保存').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('项目乙');
  docs.write(owner, related.id, { requestId: randomUUID(), baseVersion: 1, title: '新版说明' });
  await page.getByRole('link', { name: '全局搜索' }).click();
  await expect(scope).toHaveText('项目乙');
  await expect(relation).toHaveText('新版说明');
  await expect(rows(page).getByRole('heading')).toHaveText(child.title);

  docs.write(owner, root.id, { requestId: randomUUID(), baseVersion: 2, title: '项目丙' });
  docs.write(owner, related.id, { requestId: randomUUID(), baseVersion: 2, title: '最终说明' });
  await chooseFilter(page, '选择文档范围', '项目丙');
  await chooseFilter(page, '选择关联对象', '最终说明');
  await expect(scope).toHaveText('项目丙');
  await expect(relation).toHaveText('最终说明');
  docs.write(owner, root.id, { requestId: randomUUID(), baseVersion: 3, title: '项目丁' });
  docs.write(owner, related.id, { requestId: randomUUID(), baseVersion: 3, title: '已发布说明' });
  await button(page, '搜索').click();
  await expect(scope).toHaveText('项目丁');
  await expect(relation).toHaveText('已发布说明');
  await expect(rows(page).getByRole('heading')).toHaveText(child.title);
});

test('retrying a missing scope after restore reloads both results and title', async ({ page, library }) => {
  const { add, docs, owner, url } = library;
  const root = add('临时项目');
  const filters = page.getByRole('search');
  const scope = filters.locator('a[href="#doc/' + root.id + '"]');
  await page.goto(url + '/#search');
  await button(page, '筛选条件').click();
  await chooseFilter(page, '选择文档范围', root.title);
  await button(page, '搜索').click();
  await expect(rows(page).getByRole('heading')).toHaveText(root.title);
  await scope.click();
  await button(page, '移入回收站').click();
  await button(page, '确认移入回收站').click();
  await expect(page).toHaveURL(url + '/#trash');
  await page.getByRole('link', { name: '全局搜索' }).click();
  await expect(filters).toContainText('暂时无法读取标题');
  await expect(filters).not.toContainText(root.id);
  await expect(results(page).getByRole('alert')).toContainText('指定文档或资料已不可用');

  const { operation, treeVersion, baseVersion, sourceVersion, previewToken } = docs.trash.preview(owner, root.id, 'restore');
  docs.trash.apply(owner, root.id, { operation, treeVersion, baseVersion, sourceVersion, previewToken, requestId: randomUUID() });
  docs.write(owner, root.id, { requestId: randomUUID(), baseVersion, title: '复原项目' });
  await results(page).getByRole('button', { name: '重试' }).click();
  await expect(scope).toHaveText('复原项目');
  await expect(rows(page).getByRole('heading')).toHaveText('复原项目');
  await expect(filters).not.toContainText('暂时无法读取标题');
});

test('a related source title recovers independently and on search resubmission', async ({ page, library }) => {
  const { add, docs, owner, url } = library;
  const doc = add('项目记录');
  const source = docs.sources.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, documentId: doc.id, documentVersion: 1, title: '初版报告', text: '初测',
  });
  const detail = url + '/api/v1/sources/' + source.id;
  const filters = page.getByRole('search');
  const relation = filters.locator('a[href="#source/' + source.id + '"]');
  await page.route(detail, route => route.abort());
  await page.goto(url + '/#search/source/' + source.id);
  await expect(rows(page).getByRole('heading')).toHaveText(doc.title);
  await expect(filters).toContainText('暂时无法读取标题');
  await expect(filters).not.toContainText(source.id);
  await page.unroute(detail);
  docs.sources.write(owner, source.id, { requestId: randomUUID(), baseVersion: 1, title: '复测报告', text: '复测' });
  await button(page, '重试读取关联对象标题').click();
  await expect(relation).toHaveText('复测报告');
  await expect(rows(page).getByRole('heading')).toHaveText(doc.title);

  await page.route(detail, route => route.abort());
  await button(page, '搜索').click();
  await expect(filters).toContainText('暂时无法读取标题');
  await page.unroute(detail);
  docs.sources.write(owner, source.id, { requestId: randomUUID(), baseVersion: 2, title: '终版报告', text: '完成' });
  await button(page, '搜索').click();
  await expect(relation).toHaveText('终版报告');
  await expect(filters).not.toContainText('暂时无法读取标题');
  await expect(rows(page).getByRole('heading')).toHaveText(doc.title);
});

test('a remembered related source uses the latest snapshot title', async ({ page, library }) => {
  const { add, docs, owner, url } = library;
  const doc = add('项目复盘');
  const source = docs.sources.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, documentId: doc.id, documentVersion: 1, title: '初版报告', text: '初测',
  });
  await page.goto(url + '/#search');
  await button(page, '筛选条件').click();
  await chooseFilter(page, '选择关联对象', '初版报告');
  await button(page, '搜索').click();
  await expect(rows(page).getByRole('heading')).toHaveText(doc.title);
  const relation = page.getByRole('search').locator('a[href="#source/' + source.id + '"]');
  await relation.click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('初版报告');
  docs.sources.write(owner, source.id, { requestId: randomUUID(), baseVersion: 1, title: '修订报告', text: '复测' });
  await page.goBack();
  await expect(relation).toHaveText('修订报告');
  await expect(rows(page).getByRole('heading')).toHaveText(doc.title);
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
  const relatedRequest = page.waitForRequest('**/api/v1/search');
  await button(page, '选择关联对象').click();
  expect((await relatedRequest).postDataJSON()).toMatchObject({ strict: true, mode: 'text' });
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
