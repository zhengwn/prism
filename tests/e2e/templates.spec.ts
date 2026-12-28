import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import type { TemplateWrite } from '../../packages/contracts/dist/index.js';
import { Agents, Documents, OwnerAuth, type AgentSession } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Client = { id: string; session: AgentSession };
type Library = { docs: Documents; owner: string; document: string; url: string; a: Client; b: Client };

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
      function issue(name: string, rootId: string): Client {
        const grant = agents.create(owner, { name, rootId });
        return { id: grant.connection.id, session: agents.authenticate(grant.apiKey) };
      }
      const root = (title: string) => docs.write(owner, null, { title, baseVersion: 0, requestId: randomUUID() }).id;
      const document = root('Atlas');
      await use({ docs, owner, document, url, a: issue('读者 A', document), b: issue('读者 B', root('Boreal')) });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

const name = '发布复盘';
const fields = ['设备', '平台', '升级', '补充'];
const template = (baseVersion = 0, agentIds: string[] = []): TemplateWrite => ({
  requestId: randomUUID(), baseVersion, name, description: '用于发布验证',
  markdown: '## 首次启动\r\n\r\n仅在测试机 A 验证。\n', fields, agentIds,
});
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const modal = (page: Page) => page.getByRole('dialog');
const action = (page: Page, name: string) => modal(page).getByRole('button', { name, exact: true });
const field = (page: Page, name: string) => page.getByLabel(name, { exact: true });

async function edit(page: Page) {
  await button(page, '编辑').click();
  await page.getByText('属性与标签', { exact: true }).click();
}

test('deleting a repeated line in a template preserves untouched line endings', async ({ page, library }) => {
  const { docs, owner, url } = library;
  const { id } = docs.templates.write(owner, null, { ...template(), markdown: 'A\r\nA\nA\r' });
  await page.goto(url);
  await button(page, '模板库').click();
  await action(page, name).click();
  await action(page, '编辑模板').click();
  const area = field(page, '初始 Markdown');
  await area.focus();
  await area.press('Shift+ArrowDown');
  await area.press('Backspace');
  await action(page, '保存模板').click();
  await expect(modal(page).getByText('第 2 版')).toBeVisible();
  expect(docs.templates.get(owner, id).markdown).toBe('A\nA\r');
});

test('template undo after deleting every CR restores the original line endings', async ({ page, library }) => {
  const { docs, owner, url } = library;
  const markdown = '一\r二\r\n三\n四';
  const { id } = docs.templates.write(owner, null, { ...template(), markdown });
  await page.goto(url);
  await button(page, '模板库').click();
  await action(page, name).click();
  await action(page, '编辑模板').click();
  const area = field(page, '初始 Markdown');
  await area.focus();
  await area.press('Shift+ArrowDown');
  await area.press('Shift+ArrowDown');
  await area.press('Backspace');
  await expect(area).toHaveValue('三\n四');
  await area.press('ControlOrMeta+z');
  await expect(area).toHaveValue('一\n二\n三\n四');
  await action(page, '保存模板').click();
  await expect(modal(page).getByText('第 2 版')).toBeVisible();
  expect(docs.templates.get(owner, id).markdown).toBe(markdown);
});

test('navigation protects template drafts and uncertain saves opened inside a document editor', async ({ page, library }) => {
  const { docs, owner, url, document } = library;
  const current = url + '/#doc/' + document;
  await page.goto(url + '/#home');
  await page.getByRole('navigation').getByRole('link', { name: 'Atlas', exact: true }).click();
  await edit(page);
  await field(page, '文档标题').fill('未提交的标题');
  await button(page, '选用模板').click();
  await action(page, '新建模板').click();
  await field(page, '模板名称').fill(name);
  await field(page, '初始 Markdown').fill('模板草稿');
  const prompts: string[] = [];
  page.on('dialog', dialog => {
    prompts.push(dialog.message());
    void dialog.dismiss();
  });
  await page.goBack();
  await expect.poll(() => prompts[0]).toContain('未保存的模板修改');
  await expect(page).toHaveURL(current);
  await expect(field(page, '初始 Markdown')).toHaveValue('模板草稿');
  const writes: TemplateWrite[] = [];
  await page.route(url + '/api/v1/templates', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes.push(route.request().postDataJSON());
    if (writes.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await action(page, '保存模板').click();
  await expect(action(page, '重试保存')).toBeVisible();
  await page.goto(url + '/#home');
  await expect.poll(() => prompts[1]).toContain('保存结果仍未确认');
  await expect(page).toHaveURL(current);
  await action(page, '重试保存').click();
  await action(page, '应用此版本').click();
  await expect(field(page, '文档标题')).toHaveValue('未提交的标题');
  await button(page, 'Markdown 源码').click();
  await expect(field(page, '文档正文')).toHaveValue('模板草稿');
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual(writes[1]);
  expect(docs.templates.list(owner).items).toHaveLength(1);
  expect(docs.read(owner, document).version).toBe(1);
});

test('a private template can grant its latest version to one connection independently of document access', async ({ page, library }) => {
  const { docs, owner, url, a, b, document } = library;
  const templates = docs.templates;
  await page.goto(url);
  await button(page, '模板库').click();
  await action(page, '新建模板').click();
  await field(page, '模板名称').fill(name);
  await field(page, '用途').fill('用于发布验证');
  await field(page, '初始 Markdown').fill('首版');
  await field(page, '字段名').fill(fields.join('\n'));
  await expect(modal(page).getByRole('checkbox')).toHaveCount(2);
  await expect(modal(page).getByRole('checkbox', { checked: true })).toHaveCount(0);
  await action(page, '保存模板').click();
  await expect(modal(page).getByText('仅自己可见')).toBeVisible();
  const id = templates.list(owner).items[0]!.id;
  expect(templates.get(owner, id)).toMatchObject({ version: 1, name, markdown: '首版', fields, agentIds: [] });
  for (const client of [a, b]) expect(templates.list(client.session).items).toEqual([]);
  await action(page, '编辑模板').click();
  await field(page, '初始 Markdown').fill('第二版');
  await modal(page).getByRole('checkbox', { name: '读者 B' }).check();
  await action(page, '保存模板').click();
  await expect(modal(page).getByText('第 2 版')).toBeVisible();
  expect(templates.get(b.session, id)).toMatchObject({ version: 2, markdown: '第二版', agentIds: [] });
  expect(() => templates.get(b.session, id, 1)).toThrow('missing');
  expect(() => templates.get(a.session, id)).toThrow('missing');
  expect(() => docs.read(b.session, document)).toThrow('missing');
  expect(docs.read(a.session, document).markdown).toBe('');
  await field(page, '版本号').fill('1');
  await action(page, '查看版本').click();
  await expect(modal(page).getByText('首版')).toBeVisible();
  await expect(action(page, '编辑模板')).toHaveCount(0);
  await action(page, '查看最新版').click();
  await expect(modal(page).getByText('第二版')).toBeVisible();
  await action(page, '关闭模板库').click();
});

test('historical template application, edits and restoration keep metadata bound to the right revision', async ({ page, library }) => {
  const { docs, owner, url, document, a, b } = library;
  const original = docs.templates.write(owner, null, template());
  const newer = docs.templates.write(owner, original.id, {
    ...template(1, [b.id]), markdown: '新版正文', fields: ['设备', '地区'],
  });
  const link = url + '/#doc/' + document;
  await page.goto(link);
  await edit(page);
  await field(page, '标签').fill('发布\n实测');
  await button(page, '添加属性').click();
  await field(page, '属性名称 1').fill('设备');
  await field(page, '属性状态 1').selectOption('value');
  await field(page, '属性值 1').fill('测试机 A');
  await button(page, '选用模板').click();
  await action(page, name).click();
  await field(page, '版本号').fill('1');
  await field(page, '版本号').press('Enter');
  await expect(modal(page).getByText('第 1 版')).toBeVisible();
  await page.keyboard.press('Control+s');
  expect(docs.read(owner, document).version).toBe(1);
  await action(page, '应用此版本').click();
  await expect(field(page, '属性值 1')).toHaveValue('测试机 A');
  await expect(field(page, '属性名称 2')).toHaveValue('平台');
  await field(page, '属性状态 2').selectOption('unverified');
  await field(page, '属性状态 3').selectOption('not_applicable');
  await expect(field(page, '属性状态 4')).toHaveValue('unset');
  await button(page, '保存').click();
  const metadata = page.getByRole('region', { name: '属性与标签' });
  for (const text of ['测试机 A', '未验证', '不适用', '未填写', '发布', '实测']) {
    await expect(metadata.getByText(text, { exact: true })).toBeVisible();
  }
  const expected = {
    title: 'Atlas', markdown: original.markdown, template: { id: original.id, version: 1 },
    properties: [
      { name: '设备', state: 'value', value: '测试机 A' }, { name: '平台', state: 'unverified' },
      { name: '升级', state: 'not_applicable' }, { name: '补充', state: 'unset' },
    ], tags: ['发布', '实测'],
  };
  expect(docs.read(owner, document)).toMatchObject({ ...expected, version: 2 });
  expect(docs.read(a.session, document)).toMatchObject({ markdown: original.markdown, tags: expected.tags });
  expect(docs.read(a.session, document)).not.toHaveProperty('template');
  expect(() => docs.templates.get(a.session, original.id)).toThrow('missing');
  expect(() => docs.read(b.session, document)).toThrow('missing');

  await edit(page);
  await button(page, '选用模板').click();
  await action(page, name).click();
  await expect(modal(page).getByText(newer.markdown)).toBeVisible();
  await action(page, '应用此版本').click();
  await expect(field(page, '属性名称 5')).toHaveValue('地区');
  await field(page, '属性值 1').fill('测试机 B');
  await field(page, '标签').fill('');
  await button(page, '移除属性 4').click();
  await button(page, '保存').click();
  await expect(metadata.getByText('测试机 B')).toBeVisible();
  const changed = docs.read(owner, document);
  expect(changed).toMatchObject({ version: 3, markdown: original.markdown, template: { version: 2 } });
  expect(changed.tags).toBeUndefined();
  expect(changed.properties?.map(item => item.name)).toEqual(['设备', '平台', '升级', '地区']);

  await page.goto(link + '/revisions/2');
  await expect(metadata.getByText('测试机 A')).toBeVisible();
  await button(page, '恢复此版本').click();
  await button(page, '确认恢复').click();
  await expect(page).toHaveURL(link);
  await expect(metadata.getByText('测试机 A')).toBeVisible();
  expect(docs.read(owner, document)).toMatchObject({ ...expected, version: 4 });
  expect(docs.templates.get(owner, original.id)).toEqual(newer);
});

test('rebasing a new template keeps properties cleared by a concurrent edit', async ({ page, library }) => {
  const { docs, owner, url, document } = library;
  const { id, version } = docs.templates.write(owner, null, { ...template(), fields: ['设备'] });
  docs.write(owner, document, {
    requestId: randomUUID(), baseVersion: 1, properties: [{ name: '设备', state: 'value', value: '测试机 A' }],
  });
  await page.goto(url + '/#doc/' + document);
  await edit(page);
  await field(page, '属性值 1').fill(' 测试机 A ');
  await button(page, '选用模板').click();
  await action(page, name).click();
  await action(page, '应用此版本').click();
  docs.write(owner, document, { requestId: randomUUID(), baseVersion: 2, properties: [] });
  await button(page, '保存').click();
  await button(page, '基于最新版继续编辑').click();
  await expect(field(page, '属性值 1')).toHaveCount(0);
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 4 版$/)).toBeVisible();
  const saved = docs.read(owner, document);
  expect(saved.template).toEqual({ id, version });
  expect(saved.properties).toBeUndefined();
});

test('conflict resolution reloads current template grants without reauthorizing a removed reader', async ({ page, library }) => {
  const { docs, owner, url, a, b } = library;
  const first = docs.templates.write(owner, null, template(0, [a.id]));
  await page.goto(url);
  await button(page, '模板库').click();
  await action(page, name).click();
  await action(page, '编辑模板').click();
  const reader = (name: string) => modal(page).getByRole('checkbox', { name });
  await expect(reader('读者 A')).toBeChecked();
  await field(page, '初始 Markdown').fill('本地模板草稿');
  docs.templates.write(owner, first.id, { ...template(1, [b.id]), markdown: '另一处的修订' });
  await action(page, '保存模板').click();
  await expect(modal(page).getByRole('alert')).toContainText('服务器上已有第 2 版');
  await expect(modal(page).getByText('另一处的修订')).toBeVisible();
  await expect(action(page, '保存模板')).toBeDisabled();
  await action(page, '基于最新版继续编辑').click();
  await expect(field(page, '初始 Markdown')).toHaveValue('本地模板草稿');
  await expect(reader('读者 A')).not.toBeChecked();
  await expect(reader('读者 B')).toBeChecked();
  await action(page, '保存模板').click();
  await expect(modal(page).getByText('第 3 版')).toBeVisible();
  expect(docs.templates.get(owner, first.id)).toMatchObject({ markdown: '本地模板草稿', version: 3, agentIds: [b.id] });
  expect(() => docs.templates.get(a.session, first.id)).toThrow('missing');
});

test('lost create and update responses keep the original request IDs and data', async ({ page, library }) => {
  const { docs, owner, url } = library;
  const writes: TemplateWrite[] = [];
  await page.route('**/api/v1/templates**', async route => {
    if (route.request().method() === 'GET') return route.continue();
    writes.push(route.request().postDataJSON());
    if (writes.length % 2 === 0) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await page.goto(url);
  await button(page, '模板库').click();
  await action(page, '新建模板').click();
  await field(page, '模板名称').fill(name);
  for (const version of [1, 2]) {
    if (version === 2) {
      await action(page, '编辑模板').click();
      await field(page, '用途').fill('修改用途');
    }
    await action(page, '保存模板').click();
    await expect(modal(page).getByRole('alert')).toContainText('无法确认保存结果');
    await expect(field(page, '模板名称')).toBeDisabled();
    if (version === 2) {
      const id = docs.templates.list(owner).items[0]!.id;
      docs.templates.write(owner, id, { ...template(2), description: '另一处的最新用途' });
    }
    await action(page, '重试保存').click();
    await expect(modal(page).getByText('第 ' + version + ' 版')).toBeVisible();
  }
  expect(writes).toHaveLength(4);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[3]).toEqual(writes[2]);
  expect(writes[3]!.requestId).not.toBe(writes[1]!.requestId);
  await expect(modal(page).getByText('修改用途')).toBeVisible();
  await expect(action(page, '查看最新版')).toBeVisible();
  await expect(action(page, '编辑模板')).toHaveCount(0);
  await action(page, '查看最新版').click();
  await expect(modal(page).getByText('另一处的最新用途')).toBeVisible();
  expect(docs.templates.list(owner).items).toMatchObject([{ name, version: 3, description: '另一处的最新用途' }]);
});

test('the narrow dark template list loads later pages and an unavailable access list prevents saving', async ({ page, library }) => {
  const { docs, owner, url, a } = library;
  for (let i = 0; i < 31; i++) docs.templates.write(owner, null, { ...template(0, [a.id]), name: '模板 ' + i });
  const last = docs.templates.list(owner, { limit: '100' }).items.at(-1)!;
  await page.goto(url);
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 780 });
  await button(page, 'Templates').click();
  await expect(action(page, last.name)).toHaveCount(0);
  await action(page, 'Load more').click();
  await action(page, last.name).click();
  await page.route('**/api/v1/templates/agents', route => route.abort(), { times: 1 });
  await action(page, 'Edit template').click();
  await expect(action(page, 'Save template')).toBeDisabled();
  await action(page, 'Could not load. Retry').click();
  await expect(modal(page).getByRole('checkbox', { name: '读者 A' })).toBeChecked();
  expect(await modal(page).evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(modal(page)).toHaveCount(0);
  expect(docs.templates.get(owner, last.id).version).toBe(1);
});
