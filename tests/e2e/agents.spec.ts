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

function checkSetup(text: string, endpoint: string) {
  const mode = endpoint.startsWith('https:') ? ['OAuth', 'RFC 7591', 'PKCE', 'S256'] :
    ['Bearer Token', 'prism_get_skill', 'prism/SKILL.md'];
  for (const term of [endpoint, 'Prism', 'Streamable HTTP', 'prism_list_roots', 'prism_list_skills', ...mode]) {
    expect(text.includes(term), 'Missing setup detail: ' + term).toBe(true);
  }
  if (endpoint.startsWith('https:')) expect(text).not.toMatch(/API Key|Bearer Token|client_id|redirect_uri/i);
}

test('cloud setup requests only the selected OAuth scope and keeps the API key form independent', async ({ page, library }) => {
  const endpoint = 'https://prism.example.invalid/mcp';
  await page.route('**/api/v1/agents', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { endpoint, items: [] } }) : route.continue());
  await page.addInitScript(() => {
    let value = '';
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (text: string) => { value = text; }, readText: async () => value,
    } });
  });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(library.url + '/?source=private-context#doc/' + library.root.id);
  await page.getByRole('button', { name: '授权 Agent' }).click();
  const dialog = page.getByRole('dialog');
  const purposes = dialog.getByRole('group', { name: '接入用途' });
  const read = purposes.getByRole('button', { name: '只读' });
  const copy = dialog.getByRole('button', { name: '复制接入指令' });
  const preview = dialog.locator('textarea');
  await expect(read).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByText('预览指令', { exact: true }).click();
  async function checkPurpose(permission: string, scope: string) {
    await expect(copy).toHaveText('复制接入指令');
    await copy.click();
    await expect(copy).toHaveText('已复制，发给 Agent');
    const text = await page.evaluate(() => navigator.clipboard.readText());
    checkSetup(text, endpoint);
    expect(text).toBe(await preview.inputValue());
    expect(text.match(/prism:[a-z]+/g)?.join(' ')).toBe(scope);
    for (const part of [permission, '权限不足', '重新发起授权', '浏览器', '批准', '不写入']) expect(text).toContain(part);
    expect([library.root.id, 'Atlas', 'tester', 'private-context', '密钥助手'].some(value => text.includes(value))).toBe(false);
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await checkPurpose('只读', 'prism:read');
  await purposes.getByRole('button', { name: '新增文档' }).click();
  await checkPurpose('读取和新增', 'prism:read prism:create');
  const generate = dialog.getByRole('button', { name: '生成 API Key' });
  await expect(generate).toBeHidden();
  await dialog.getByText('使用 API Key（兼容方式）').click();
  await expect(generate).toBeVisible();
  await dialog.getByLabel('连接名称').fill('密钥助手');
  await purposes.getByRole('button', { name: '修订文档' }).click();
  await checkPurpose('读取、新增和修订', 'prism:read prism:create prism:write');
  await expect(dialog.getByRole('radio', { name: /只读/ })).toBeChecked();
  expect(library.agents.list(library.owner)).toHaveLength(0);
  await generate.click();
  await expect(dialog.getByText('连接密钥已生成')).toBeVisible();
  await expect(purposes).toHaveCount(0);
  const key = await dialog.locator('code').last().innerText();
  await copy.click();
  const keyPrompt = await page.evaluate(() => navigator.clipboard.readText());
  expect(keyPrompt.includes(key) || /prism:|OAuth|密钥助手/.test(keyPrompt)).toBe(false);
  expect(keyPrompt.includes('Bearer Token')).toBe(true);
  await dialog.getByRole('button', { name: '已保存密钥' }).click();
  await expect(read).toHaveAttribute('aria-pressed', 'true');
  await checkPurpose('只读', 'prism:read');
  expect(library.agents.list(library.owner).map(item => item.access)).toEqual(['read']);
});

test('dynamic consent identifies the recipient and needs an explicit root even with an empty library', async ({ page, library }) => {
  const host = 'subdomain'.repeat(6) + '.client.example.invalid';
  const callback = 'https://' + host + ':8443/oauth/callback';
  const choices: unknown[] = [];
  await page.route('**/api/v1/oauth/preview', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      dynamic: true, clientId: 'test-client', redirectUri: callback, maxAccess: 'write',
    } });
    choices.push(route.request().postDataJSON());
    return route.fulfill({ status: 400, json: { error: 'invalid_request' } });
  });
  await page.route(url => url.pathname === '/api/v1/documents',
    route => route.fulfill({ json: { items: [], next: null } }), { times: 1 });
  await page.goto(library.url + '/#oauth/preview');
  await expect(page.getByRole('heading', { name: /身份未经验证/ })).toBeVisible();
  await expect(page.getByText(host + ':8443', { exact: true })).toBeVisible();
  await expect(page.getByText(callback, { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '允许访问' })).toBeDisabled();
  await expect(page.getByRole('link', { name: '在新标签页新建文档' })).toHaveAttribute('target', '_blank');
  await page.setViewportSize({ width: 360, height: 720 });
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await expect(page.getByRole('heading', { name: /Unverified identity/ })).toBeVisible();
  const name = page.getByLabel('Connection name');
  const defaultName = '…' + host.slice(-63);
  await expect(name).toHaveValue(defaultName);
  await name.fill('My agent');
  await page.getByRole('button', { name: 'Refresh document list' }).click();
  const root = page.getByRole('radio', { name: 'Atlas', exact: true });
  await expect(root).not.toBeChecked();
  await expect(page.getByRole('radio', { name: /Read only/ })).toBeChecked();
  await expect(page.getByRole('button', { name: 'Allow access' })).toBeDisabled();
  await root.check();
  await expect(name).toHaveValue('My agent');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await name.clear();
  await page.getByRole('button', { name: 'Allow access' }).click();
  await expect.poll(() => choices).toEqual([{ approve: true, rootId: library.root.id, name: defaultName, access: 'read' }]);
});

test('a noncanonical MCP address cannot become an instruction for the agent', async ({ page, library }) => {
  await page.route('**/api/v1/agents', route => route.fulfill({
    json: { endpoint: library.url + '/mcp?source=private-context', items: [] },
  }));
  await page.goto(library.url);
  await page.getByRole('button', { name: 'Agent 接入' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '复制接入指令' })).toHaveCount(0);
  await expect(dialog.locator('textarea')).toHaveCount(0);
  await expect(dialog).not.toContainText('private-context');
  await expect(dialog.locator('code')).toHaveCount(0);
});

test('returning from another tab refreshes grants without losing the form or clearing the last good list', async ({ page, context, library }) => {
  const { url, root, agents, owner } = library;
  const doc = url + '/#doc/' + root.id;
  await page.goto(doc);
  await page.getByRole('button', { name: '授权 Agent' }).click();
  const dialog = page.getByRole('dialog');
  const reload = dialog.getByRole('button', { name: '刷新列表' });
  const name = dialog.getByLabel('连接名称');
  const access = dialog.getByRole('radio', { name: /仅建议/ });
  await name.fill('未提交的连接');
  await access.check();
  await expect(dialog.getByText('还没有授权任何 Agent。')).toBeVisible();

  const other = await context.newPage();
  await other.goto(doc);
  await other.getByRole('button', { name: '授权 Agent' }).click();
  await other.getByLabel('连接名称').fill('另一标签页的连接');
  await other.getByRole('button', { name: '生成 API Key' }).click();
  await other.getByRole('button', { name: '已保存密钥' }).click();
  await page.bringToFront();
  // Headless browsers do not always emit a focus event when activating a tab.
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  const row = dialog.getByRole('group', { name: /另一标签页的连接/ });
  await expect(row).toBeVisible();
  await expect(reload).toBeEnabled();
  await expect(name).toHaveValue('未提交的连接');
  await expect(access).toBeChecked();

  await page.route('**/api/v1/agents', route => route.abort(), { times: 1 });
  await reload.click();
  await expect(dialog.getByRole('alert')).toContainText('连接列表刷新失败');
  await expect(row).toBeVisible();
  await expect(row.getByRole('button', { name: '撤销' })).toBeDisabled();
  agents.revoke(owner, agents.list(owner)[0]!.id);
  await reload.click();
  await expect(row.getByText('已撤销')).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(name).toHaveValue('未提交的连接');
  await expect(access).toBeChecked();
  expect(agents.list(owner)).toHaveLength(1);
});

test('without an open document, a denied copy selects the server-provided setup instructions', async ({ page, library }) => {
  const endpoint = 'https://prism.example.invalid:8443/mcp';
  await page.route('**/api/v1/agents', route => route.fulfill({ json: { endpoint, items: [] } }));
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: () => Promise.reject(new Error('Clipboard unavailable')) },
  }));
  await page.goto(library.url + '/?source=private-context');
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 720 });
  await page.getByRole('button', { name: 'Connect an agent' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Copy setup instructions', exact: true }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  const preview = dialog.locator('textarea');
  await expect(preview).toBeVisible();
  await expect(preview).toHaveJSProperty('readOnly', true);
  await expect(preview).toBeFocused();
  expect(await preview.evaluate(el =>
    el instanceof HTMLTextAreaElement && el.selectionStart === 0 && el.selectionEnd === el.value.length)).toBe(true);
  const text = await preview.inputValue();
  checkSetup(text, endpoint);
  expect(text).toContain('browser');
  expect(text).not.toMatch(/private-context|127\.0\.0\.1|[\u4e00-\u9fff]/u);
  const purposes = dialog.getByRole('group', { name: 'Connection purpose' });
  await purposes.getByRole('button', { name: 'Edit', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(preview).toHaveValue(/prism:read prism:create prism:write.*Do not write/);
  await purposes.getByRole('button', { name: 'Create', exact: true }).click();
  await dialog.getByRole('button', { name: 'Copy setup instructions' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(preview).toBeFocused();
  const create = await preview.inputValue();
  expect(create.match(/prism:[a-z]+/g)).toEqual(['prism:read', 'prism:create']);
  expect(create).not.toMatch(/private-context|127\.0\.0\.1|[\u4e00-\u9fff]/u);
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(library.agents.list(library.owner)).toHaveLength(0);
});

test('the owner shares a subtree, observes an agent contribution, rotates and revokes access', async ({ page, library }) => {
  const { url, root } = library;
  await page.addInitScript(() => {
    // Consume each write once. A stale clipboard must not make a later copy appear successful.
    let value = '';
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: async (text: string) => { value = text; },
      readText: async () => { const result = value; value = ''; return result; },
    } });
  });
  await page.goto(url + '/#doc/' + root.id);
  const panel = page.getByRole('dialog');
  const copySetup = async () => {
    await panel.getByRole('button', { name: '复制接入指令', exact: true }).click();
    return page.evaluate(() => navigator.clipboard.readText());
  };
  await page.getByRole('button', { name: '授权 Agent' }).click();
  await expect(panel.getByText('「Atlas」及其全部子文档')).toBeVisible();
  await expect(panel.getByRole('group', { name: '接入用途' })).toHaveCount(0);
  await expect(panel.getByRole('radio', { name: /只读/ })).toBeChecked();
  await panel.getByLabel('连接名称').fill('Review bot');
  await panel.getByText('预览指令', { exact: true }).click();
  const preview = panel.locator('textarea');
  await expect(preview).toHaveJSProperty('readOnly', true);
  const prompt = await preview.inputValue();
  checkSetup(prompt, url + '/mcp');
  expect(prompt).toMatch(/[\u4e00-\u9fff]/u);
  expect([root.title, root.id, 'Review bot', 'tester'].some(value => prompt.includes(value))).toBe(false);
  expect(await copySetup() === prompt).toBe(true);
  expect(library.agents.list(library.owner)).toHaveLength(0);
  await panel.getByRole('radio', { name: /读取和新增/ }).check();
  await panel.getByText('生成 API Key').click();
  await expect(panel.getByText('连接密钥已生成')).toBeVisible();
  const endpoint = await panel.locator('code').first().innerText();
  expect(endpoint).toBe(url + '/mcp');
  const key = await panel.locator('code').last().innerText();
  // Compare booleans so a regression cannot print the issued key in an assertion diff.
  expect(await copySetup() === prompt).toBe(true);
  const returnWhileSavingKey = async (secret: string) => {
    const directoryRequests: string[] = [];
    const seen = (r: import('@playwright/test').Request) => {
      if (r.url() === url + '/api/v1/agents') directoryRequests.push(r.method());
    };
    page.on('request', seen);
    const currentDocument = new URL(page.url()).hash.split('/')[1];
    const refreshed = page.waitForResponse(url + '/api/v1/documents/' + currentDocument + '?ancestors=1');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await refreshed;
    page.off('request', seen);
    expect(directoryRequests).toEqual([]);
    expect(await panel.locator('code').last().innerText() === secret).toBe(true);
  };
  await returnWhileSavingKey(key);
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
  expect(await copySetup() === prompt).toBe(true);
  await returnWhileSavingKey(newKey);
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
  await page.route(endpoint + '?ancestors=1', route => route.abort(), { times: 1 });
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
  await page.route(endpoint + '?ancestors=1', route => route.abort());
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
