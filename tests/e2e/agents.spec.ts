import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/dist/index.js';

type Library = {
  url: string;
  root: ReturnType<Documents['read']>;
  docs: Documents;
  owner: string;
  agents: Agents;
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
      const docs = new Documents(storage.documents);
      const owner = storage.auth.owner()!.id;
      const root = docs.write(owner, null, {
        requestId: randomUUID(), title: 'Atlas', baseVersion: 0,
      });
      await context.addCookies([{ name: 'prism_agent_test_session', value: session.token, url }]);
      await use({ url, root, docs, owner, agents: new Agents(storage.agents) });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

function writer({ agents, root, owner }: Library) {
  const grant = agents.create(owner, { name: 'Atlas bot', rootId: root.id, access: 'write' });
  return agents.authenticate(grant.apiKey);
}

async function editSource(page: Page) {
  await page.getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
}

test('the owner shares a subtree, observes an agent contribution, rotates and revokes access', async ({ page, library }) => {
  const { url, root } = library;
  await page.goto(url + '/#doc/' + root.id);
  const panel = page.getByRole('dialog');
  await page.getByRole('button', { name: '授权 Agent' }).click();
  await expect(panel.getByText('「Atlas」及其全部子文档')).toBeVisible();
  await expect(panel.getByRole('radio', { name: /只读/ })).toBeChecked();
  await panel.getByLabel('连接名称').fill('Review bot');
  await panel.getByRole('radio', { name: /读取和新增/ }).check();
  await panel.getByText('生成 API Key').click();
  await expect(panel.getByText('连接密钥已生成')).toBeVisible();
  const endpoint = await panel.locator('code').first().innerText();
  expect(endpoint).toBe(url + '/mcp');
  const key = await panel.locator('code').last().innerText();
  expect(await page.evaluate(secret => JSON.stringify([localStorage, sessionStorage]).includes(secret), key)).toBe(false);
  await panel.getByText('已保存密钥').click();
  await expect(panel.locator('code')).toHaveCount(1);
  await page.keyboard.press('Escape');

  const create = (token: string) => fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: {
      name: 'prism_create_document', arguments: {
        parent_id: root.id, request_id: 'once', title: '复盘', body: '实际验证范围',
      },
    } }),
  });
  const response = await create(key);
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('documentId');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await page.getByRole('article').getByText('复盘', { exact: true }).click();
  await expect(page.getByText(/Agent · Review bot/)).toBeVisible();
  await editSource(page);
  await page.getByLabel('文档正文').fill('正在编辑的本地草稿');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByLabel('文档正文')).toHaveValue('正在编辑的本地草稿');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect(page.getByText('正在编辑的本地草稿')).toBeVisible();
  await page.getByRole('button', { name: 'Agent 接入' }).click();
  page.on('dialog', d => d.accept());
  await panel.getByText('更换密钥').click();
  await expect(panel.getByText('连接密钥已生成')).toBeVisible();
  const newKey = await panel.locator('code').last().innerText();
  expect((await create(key)).status).toBe(401);
  expect((await create(newKey)).status).toBe(200);
  await panel.getByText('已保存密钥').click();
  await panel.getByText('撤销', { exact: true }).click();
  await expect(panel.getByText('已撤销')).toBeVisible();
  expect((await create(newKey)).status).toBe(401);
  await page.keyboard.press('Escape');
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.getByRole('button', { name: 'Agent connections' }).click();
  await expect(panel.getByText('Revoked')).toBeVisible();
});

test('a draft elsewhere does not block new agent edits or reopen collapsed ancestors', async ({ page, library }) => {
  const { url, root, docs, owner } = library;
  const agent = writer(library);
  const child = docs.write(owner, null, {
    requestId: randomUUID(), parentId: root.id, title: '验收记录', baseVersion: 0,
  });
  await page.goto(url + '/#doc/' + root.id);
  await editSource(page);
  await page.getByLabel('文档正文').fill('本地概览');
  const nav = page.getByRole('navigation');
  await nav.getByRole('button', { name: '展开「Atlas」' }).click();
  await nav.getByText(child.title).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(child.title);
  await nav.getByRole('button', { name: '收起「Atlas」' }).click();

  docs.write(agent, child.id, { requestId: randomUUID(), baseVersion: 1, append: '仅测了首次启动' });
  docs.write(agent, null, {
    requestId: randomUUID(), parentId: child.id, title: '日志', baseVersion: 0,
  });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByText('仅测了首次启动')).toBeVisible();
  await expect(page.getByText(/Agent · Atlas bot.*第 2 版/)).toBeVisible();
  await expect(page.getByRole('article').getByText('日志')).toBeVisible();
  await expect(nav.getByRole('button', { name: '展开「Atlas」' })).toBeVisible();
  await page.getByRole('main').getByRole('link', { name: 'Atlas' }).click();
  await page.getByRole('button', { name: 'Markdown 源码', exact: true }).click();
  await expect(page.getByLabel('文档正文')).toHaveValue('本地概览');
});

test('a draft survives a failed refresh and shows the agent revision before saving', async ({ page, library }) => {
  const { url, root, docs, owner } = library;
  const agent = writer(library);
  await page.goto(url + '/#doc/' + root.id);
  await editSource(page);
  const body = page.getByLabel('文档正文');
  await body.fill('草稿第一句');
  const endpoint = url + '/api/v1/documents/' + root.id;
  await page.route(endpoint, route => route.abort(), { times: 1 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('alert')).toContainText('刷新失败');
  await expect(body).toBeFocused();
  await body.fill('未提交的修正');
  docs.write(agent, root.id, {
    requestId: randomUUID(), baseVersion: 1, title: 'Atlas 修订', append: 'Agent 提交的结果',
  });
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('服务器上已有第 2 版');
  await expect(page.getByText(/Agent · Atlas bot.*第 2 版/)).toBeVisible();
  await expect(page.getByText('基于第 1 版')).toBeVisible();
  await expect(page.getByLabel('文档标题')).toHaveValue('Atlas');
  await expect(body).toHaveValue('未提交的修正');
  await expect(page.getByRole('button', { name: '保存', exact: true })).toBeDisabled();

  docs.write(agent, root.id, { requestId: randomUUID(), baseVersion: 2, append: '及补充' });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByText('Agent 提交的结果及补充')).toBeVisible();
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(page.getByRole('alert')).toContainText('Version 3');
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('button', { name: 'Continue from latest version' }).click();
  await page.getByLabel('Document content').fill('修正与补充');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText(/tester.*Version 4/)).toBeVisible();
  expect(docs.read(owner, root.id)).toMatchObject({ version: 4, markdown: '修正与补充', authorId: owner });
});

test('retrying a lost save response keeps a newer revision seen in the background', async ({ page, library }) => {
  const { url, root, docs, owner } = library;
  await page.goto(url + '/#doc/' + root.id);
  await editSource(page);
  await page.getByLabel('文档正文').fill('只提交一次');
  const endpoint = url + '/api/v1/documents/' + root.id;
  await page.route(endpoint, async route => {
    await route.fetch();
    await route.abort();
  }, { times: 1 });
  const save = page.getByRole('button', { name: '保存', exact: true });
  await save.click();
  await expect(page.getByRole('alert')).toContainText('重新保存');
  docs.write(writer(library), root.id, {
    requestId: randomUUID(), baseVersion: 2, title: '新标题', append: '，随后补充',
  });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('main').getByRole('link', { name: '新标题' })).toBeVisible();
  await page.route(endpoint, route => route.request().method() === 'GET' ? route.abort() : route.continue());
  await save.click();
  await expect(page.getByRole('alert')).toContainText('刷新失败');
  await expect(page.getByText(/Agent · Atlas bot.*第 3 版/)).toBeVisible();
  await expect(page.getByText('只提交一次，随后补充')).toBeVisible();
  expect(docs.read(owner, root.id)).toMatchObject({ version: 3, markdown: '只提交一次，随后补充' });
});

test('a rejected retry clears the unknown save state and tracks further revisions', async ({ page, library }) => {
  const { url, root, docs } = library;
  const agent = writer(library);
  await page.goto(url + '/#doc/' + root.id);
  await editSource(page);
  await page.getByLabel('文档正文').fill('尚未送达的草稿');
  const save = page.getByRole('button', { name: '保存', exact: true });
  await page.route(url + '/api/v1/documents/' + root.id, route => route.abort(), { times: 1 });
  await save.click();
  await expect(page.getByRole('alert')).toContainText('重新保存');
  docs.write(agent, root.id, { requestId: randomUUID(), baseVersion: 1, append: '首次修订' });
  await save.click();
  await expect(page.getByRole('alert')).toContainText('服务器上已有第 2 版');
  await expect(page.getByText(/重新保存/)).toHaveCount(0);
  docs.write(agent, root.id, { requestId: randomUUID(), baseVersion: 2, append: '及更正' });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.getByRole('alert')).toContainText('服务器上已有第 3 版');
  await expect(page.getByLabel('文档正文')).toHaveValue('尚未送达的草稿');
  await expect(save).toBeDisabled();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '采用服务器版本' }).click();
  await expect(page.getByText(/Agent · Atlas bot.*第 3 版/)).toBeVisible();
  await expect(page.getByText('首次修订及更正')).toBeVisible();
});

test('refresh keeps loaded child pages and retry updates them without duplicates', async ({ page, library }) => {
  const { url, root, docs, owner } = library;
  const last = Array.from({ length: 51 }, (_, i) => docs.write(owner, null, {
    requestId: randomUUID(), parentId: root.id, title: '记录 ' + (i + 1), baseVersion: 0,
  })).at(-1)!;
  await page.goto(url + '/#doc/' + root.id);
  const article = page.getByRole('article');
  const nav = page.getByRole('navigation');
  await nav.getByRole('button', { name: '展开「Atlas」' }).click();
  for (const list of [article, nav]) {
    await list.getByRole('button', { name: '加载更多' }).click();
    await expect(list.getByText(last.title, { exact: true })).toBeVisible();
  }
  docs.write(writer(library), last.id, { requestId: randomUUID(), baseVersion: 1, title: '更新的记录' });
  await page.route(url => url.pathname === '/api/v1/documents' && url.searchParams.has('after'),
    route => route.abort(), { times: 2 });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const retry = page.getByRole('button', { name: '载入失败，点击重试' });
  await expect(retry).toHaveCount(2);
  for (const list of [article, nav]) {
    await expect(list.getByText(last.title, { exact: true })).toBeVisible();
    await list.getByRole('button', { name: '载入失败，点击重试' }).click();
    await expect(list.getByText('更新的记录')).toBeVisible();
    await expect(list.getByText(last.title, { exact: true })).toHaveCount(0);
    await expect(list.getByText('记录 1', { exact: true })).toHaveCount(1);
  }
});
