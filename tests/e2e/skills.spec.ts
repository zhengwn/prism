import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import { officialSkill } from '../../packages/contracts/dist/index.js';
import { Agents, Documents, OwnerAuth, type AgentSession } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Client = { id: string; session: AgentSession };
type Library = {
  docs: Documents; agents: Agents; owner: string; url: string; a: Client; b: Client; parentId: string; templateId: string;
};

const test = base.extend<{ library: Library; mcp: boolean }>({
  mcp: [true, { option: true }],
  library: async ({ context, mcp }, use) => {
    const storage = openMemoryStorage();
    const app = buildApp({ storage, localMcp: mcp, webRoot: resolve('apps/web/dist') });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const auth = new OwnerAuth(storage.auth);
      const session = await auth.authenticate('setup', {
        username: 'tester', password: randomUUID(), code: auth.issueCode('setup'),
      });
      if (typeof session === 'string') throw new Error('Fixture setup failed');
      await context.addCookies([{ name: mcp ? 'prism_agent_test_session' : 'prism_test_session', value: session.token, url }]);
      const owner = storage.auth.owner()!.id;
      const docs = new Documents(storage.documents);
      const agents = new Agents(storage.agents);
      const add = (title: string) => docs.write(owner, null, { title, baseVersion: 0, requestId: randomUUID() }).id;
      function issue(name: string, rootId: string): Client {
        const grant = agents.create(owner, { name, rootId, access: 'create' });
        return { id: grant.connection.id, session: agents.authenticate(grant.apiKey) };
      }
      const parentId = add('Atlas');
      const a = issue('协作端 A', parentId);
      const b = issue('协作端 B', add('Boreal'));
      const templateId = docs.templates.write(owner, null, {
        requestId: randomUUID(), baseVersion: 0, name: '发布复盘', description: '验证', markdown: '## 现象', fields: [], agentIds: [b.id],
      }).id;
      await use({ docs, agents, owner, url, a, b, parentId, templateId });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const field = (page: Page, name: string) => page.getByRole('textbox', { name, exact: true });
const select = (page: Page, name: string) => page.getByRole('combobox', { name, exact: true });
const reader = (page: Page, name: string) => page.getByRole('checkbox', { name: '协作端 ' + name });
const revision = (page: Page) => select(page, '版本记录');
const entry = (baseVersion = 0, body = '初版规则') => ({
  name: '查找项目', description: '按任务搜索', body, requestId: randomUUID(), baseVersion,
});

test('an authorized client needs no custom skill and the optional official download stays separate', async ({ page, library }) => {
  const { docs, owner, a, url, parentId } = library;
  await page.goto(url + '/#doc/' + parentId);
  await button(page, '授权 Agent').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('连接名称').fill('只读助手');
  await button(page, '生成 API Key').click();
  await expect(dialog.getByText(/自动收到 Prism 官方 Skill/)).toBeVisible();
  await button(page, '已保存密钥').click();
  await dialog.getByRole('link', { name: '管理 Prism 规则' }).click();
  const official = page.getByRole('region', { name: 'Prism 官方 Skill' });
  await expect(official).toContainText('只读 · v' + officialSkill.version);
  await expect(official).toContainText('无需手动安装');
  await expect(official.getByRole('button', { name: /编辑规则|预览发布|停用规则/ })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '还没有自定义规则' })).toBeVisible();
  expect(docs.skills.list(owner).items).toEqual([]);

  const custom = docs.skills.write(owner, null, { ...entry(), action: 'publish', agentIds: [a.id] });
  await page.reload();
  const link = page.getByRole('link', { name: /查找项目/ });
  await expect(link).toBeVisible();
  await expect(page.getByText('还没有自定义规则')).toHaveCount(0);
  const downloading = page.waitForEvent('download');
  await button(page, '下载官方 SKILL.md').click();
  const file = await downloading;
  expect(file.suggestedFilename()).toBe('SKILL.md');
  const markdown = await readFile(await file.path(), 'utf8');
  expect(markdown).toContain('name: ' + officialSkill.skillId + '\n');
  expect(markdown).toContain('prism_search');
  expect(markdown).not.toContain(custom.body);
  expect(markdown).not.toContain(a.id);
  expect(markdown).not.toContain(parentId);
  await link.click();
  await expect(button(page, '下载 SKILL.md')).toBeVisible();
  await expect(button(page, '下载官方 SKILL.md')).toHaveCount(0);
});

test('an owner reviews the exact text and recipients, keeps the live version while drafting and exports it', async ({ page, library }) => {
  const { docs, owner, a, b, url, parentId, templateId } = library;
  const skills = docs.skills;
  const body = '## 查重\n\n先回查原始记录。\n<!-- 说明 -->\n<img src="https://example.invalid/tracker">';
  const external: string[] = [];
  await page.route('https://example.invalid/**', route => route.abort());
  page.on('request', request => { if (request.url().includes('example.invalid')) external.push(request.url()); });
  await page.goto(url);
  await button(page, 'Agent 接入').click();
  await page.getByRole('dialog').getByRole('link', { name: '管理 Prism 规则' }).click();
  await page.getByRole('link', { name: '新建规则' }).click();
  await expect(button(page, '保存草稿')).toBeDisabled();
  await button(page, '填入项目复盘示例').click();
  await expect(field(page, '规则正文')).toHaveValue(/Prism/);
  await field(page, '规则正文').fill(body);
  await select(page, '建议父文档（可选）').selectOption(parentId);
  await select(page, '建议模板（可选）').selectOption(templateId);
  await button(page, '保存草稿').click();
  await expect(revision(page)).toHaveValue('1');
  const id = skills.list(owner).items[0]!.id;
  await expect(page).toHaveURL(url + '/#skills/' + id);
  expect(skills.detail(owner, id).entry).toMatchObject({ body, parentId, templateId, publishedVersion: null });
  expect(skills.list(a.session).items).toEqual([]);
  await expect(button(page, '下载 SKILL.md')).toHaveCount(0);
  await button(page, '预览发布').click();
  await expect(page.locator('article pre')).toHaveText(body);
  await expect(page.locator('article img')).toHaveCount(0);
  await expect(page.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await expect(button(page, '批准发布')).toBeDisabled();
  await reader(page, 'B').check();
  await button(page, '返回编辑').click();
  await button(page, '预览发布').click();
  await expect(reader(page, 'B')).not.toBeChecked();
  await reader(page, 'A').check();
  await button(page, '批准发布').click();
  await expect(revision(page)).toHaveValue('2');
  expect(skills.get(a.session, id)).toMatchObject({ body, parentId, version: 1 });
  expect(skills.get(a.session, id)).not.toHaveProperty('templateId');
  expect(skills.list(b.session).items).toEqual([]);
  const suggestion = '<img src="https://example.invalid/ignore"> 建议补充反例';
  skills.suggest(a.session, id, { requestId: randomUUID(), version: 1, text: suggestion });
  await button(page, '编辑规则').click();
  await field(page, '规则正文').fill('私有草稿');
  await button(page, '保存草稿').click();
  await expect(revision(page)).toHaveValue('3');
  const suggestions = page.getByRole('region', { name: '改进建议' });
  await expect(suggestions).toContainText(suggestion);
  await expect(suggestions.locator('button, a, img, input, textarea')).toHaveCount(0);
  await expect(page.locator('article pre')).toHaveText('私有草稿');
  expect(skills.get(a.session, id)).toMatchObject({ body, version: 1 });
  const downloading = page.waitForEvent('download');
  await button(page, '下载 SKILL.md').click();
  const file = await downloading;
  expect(file.suggestedFilename()).toBe('SKILL.md');
  const markdown = await readFile(await file.path(), 'utf8');
  expect(markdown).toContain(body);
  expect(markdown).not.toContain('私有草稿');
  expect(markdown).not.toContain(parentId);
  expect(markdown).not.toContain(templateId);
  await button(page, '查看生效发布版').click();
  await expect(revision(page)).toHaveValue('2');
  await expect(page.locator('article pre')).toHaveText(body);
  await expect(button(page, '编辑规则')).toHaveCount(0);
  expect(external).toEqual([]);
});

test('deleting a repeated line in a skill preserves untouched line endings', async ({ page, library }) => {
  const { docs: { skills }, owner, url } = library;
  const { id } = skills.write(owner, null, { ...entry(0, 'A\r\nA\nA\r'), action: 'draft' });
  await page.goto(url + '/#skills/' + id);
  await button(page, '编辑规则').click();
  const area = field(page, '规则正文');
  await area.focus();
  await area.press('Shift+ArrowDown');
  await area.press('Delete');
  await button(page, '保存草稿').click();
  await expect(revision(page)).toHaveValue('2');
  expect(skills.detail(owner, id).entry.body).toBe('A\nA\r');
});

test('skill redo deletes the original repeated line after a selection change', async ({ page, library }) => {
  const { docs: { skills }, owner, url } = library;
  const { id } = skills.write(owner, null, { ...entry(0, 'A\r\nA\nA\r'), action: 'draft' });
  await page.goto(url + '/#skills/' + id);
  await button(page, '编辑规则').click();
  const area = field(page, '规则正文');
  await area.focus();
  await area.press('Shift+ArrowDown');
  await area.press('Delete');
  await area.press('ControlOrMeta+z');
  await expect(area).toHaveValue('A\nA\nA\n');
  await area.evaluate(el => {
    if (el instanceof HTMLTextAreaElement) el.setSelectionRange(el.value.length, el.value.length);
  });
  await area.press('ControlOrMeta+Shift+z');
  await expect(area).toHaveValue('A\nA\n');
  await button(page, '保存草稿').click();
  await expect(revision(page)).toHaveValue('2');
  expect(skills.detail(owner, id).entry.body).toBe('A\nA\r');
});

test('history allows rollback of a release with a fresh audience and disable preserves the latest draft', async ({ page, library }) => {
  const { docs: { skills }, owner, a, b, url } = library;
  const { id } = skills.write(owner, null, { ...entry(), action: 'publish', agentIds: [a.id] });
  skills.write(owner, id, { ...entry(1, '中间草稿'), action: 'draft' });
  skills.write(owner, id, { ...entry(2, '第二发布版'), action: 'publish', agentIds: [a.id] });
  await page.goto(url + '/#skills/' + id);
  await revision(page).selectOption('2');
  await expect(page.locator('article pre')).toHaveText('中间草稿');
  await expect(button(page, '回滚至此版')).toHaveCount(0);
  await revision(page).selectOption('1');
  await button(page, '回滚至此版').click();
  await expect(page.locator('article pre')).toHaveText('初版规则');
  await expect(reader(page, 'A')).not.toBeChecked();
  await expect(button(page, '确认回滚并发布')).toBeDisabled();
  await reader(page, 'B').check();
  await button(page, '确认回滚并发布').click();
  await expect(revision(page)).toHaveValue('4');
  await expect(page.locator('article')).toContainText('来自记录 1');
  expect(skills.get(b.session, id)).toMatchObject({ version: 3, body: '初版规则' });
  expect(skills.list(a.session).items).toEqual([]);
  await button(page, '编辑规则').click();
  await field(page, '规则正文').fill('尚未发布');
  await button(page, '保存草稿').click();
  await button(page, '查看生效发布版').click();
  await button(page, '停用规则').click();
  await expect(page.locator('article pre')).toHaveText('初版规则');
  await button(page, '确认停用').click();
  await expect(revision(page)).toHaveValue('6');
  await expect(page.locator('article pre')).toHaveText('尚未发布');
  await expect(button(page, '下载 SKILL.md')).toHaveCount(0);
  expect(skills.list(b.session).items).toEqual([]);
  expect(skills.detail(owner, id).entry).toMatchObject({ release: 3, publishedVersion: null });
});

test('concurrent edits require a fresh review and an uncertain response retries the identical release', async ({ page, library }) => {
  const { docs: { skills }, owner, a, b, url } = library;
  const { id } = skills.write(owner, null, { ...entry(), action: 'draft' });
  await page.goto(url + '/#skills/' + id);
  await button(page, '编辑规则').click();
  await field(page, '规则正文').fill('本地修改');
  await button(page, '预览发布').click();
  await reader(page, 'A').check();
  skills.write(owner, id, { ...entry(1, '另一个窗口修改'), action: 'draft' });
  await button(page, '批准发布').click();
  await expect(page.getByRole('alert')).toContainText('规则已被修改');
  await expect(page.locator('article pre')).toHaveText(['本地修改', '另一个窗口修改']);
  await button(page, '保留输入并基于最新记录编辑').click();
  await expect(field(page, '规则正文')).toHaveValue('本地修改');
  await button(page, '预览发布').click();
  await expect(reader(page, 'A')).not.toBeChecked();
  await reader(page, 'B').check();
  const sent: (string | null)[] = [];
  await page.route('**/api/v1/skills/' + id, async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    sent.push(route.request().postData());
    if (sent.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await button(page, '批准发布').click();
  await expect(page.getByRole('alert')).toContainText('未能确认提交结果');
  await expect(reader(page, 'B')).toBeDisabled();
  await button(page, '重试提交').click();
  await expect(revision(page)).toHaveValue('3');
  expect(sent).toHaveLength(2);
  expect(sent[0]).toBe(sent[1]);
  expect(skills.detail(owner, id).versions).toHaveLength(3);
  expect(skills.get(b.session, id)).toMatchObject({ body: '本地修改', version: 1 });
  expect(skills.list(a.session).items).toEqual([]);
});

test('a mismatched skill receipt cannot discard a draft or cause a second write', async ({ page, library }) => {
  const { docs: { skills }, owner, url } = library;
  const { id } = skills.write(owner, null, { ...entry(), action: 'draft' });
  await page.goto(url + '/#skills/' + id);
  await button(page, '编辑规则').click();
  await field(page, '规则正文').fill('新草稿');
  const sent: (string | null)[] = [];
  await page.route('**/api/v1/skills/' + id, async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    sent.push(route.request().postData());
    if (sent.length > 1) return route.continue();
    const saved = await route.fetch();
    await route.fulfill({ status: 200, json: { ...await saved.json(), version: 1 } });
  });
  await button(page, '保存草稿').click();
  await expect(page.getByRole('alert')).toContainText('未能确认提交结果');
  await expect(field(page, '规则正文')).toHaveValue('新草稿');
  await button(page, '重试提交').click();
  await expect(revision(page)).toHaveValue('2');
  expect(sent).toEqual([sent[0], sent[0]]);
  expect(skills.detail(owner, id).versions).toHaveLength(2);
});

test('stale downloads fail closed after replacement or disable', async ({ page, library }) => {
  const { docs: { skills }, owner, a, url } = library;
  const { id } = skills.write(owner, null, { ...entry(), action: 'publish', agentIds: [a.id] });
  const downloads: string[] = [];
  page.on('download', file => downloads.push(file.suggestedFilename()));
  await page.goto(url + '/#skills/' + id);
  await expect(revision(page)).toHaveValue('1');
  skills.write(owner, id, { ...entry(1, '刷新后可见'), action: 'publish', agentIds: [a.id] });
  await button(page, '下载 SKILL.md').click();
  await expect(page.getByRole('alert')).toContainText('发布版已更换或停用');
  await page.getByRole('alert').getByRole('button', { name: '查看最新记录' }).click();
  await expect(revision(page)).toHaveValue('2');
  skills.write(owner, id, { action: 'disable', baseVersion: 2, requestId: randomUUID() });
  await button(page, '下载 SKILL.md').click();
  await expect(page.getByRole('alert')).toContainText('发布版已更换或停用');
  expect(downloads).toEqual([]);
});

test('a revoked recipient forces a new choice before publication', async ({ page, library }) => {
  const { docs: { skills }, owner, a, b, agents, url } = library;
  const { id } = skills.write(owner, null, { ...entry(), action: 'draft' });
  await page.goto(url + '/#skills/' + id);
  await button(page, '预览发布').click();
  await reader(page, 'A').check();
  agents.revoke(owner, a.id);
  await button(page, '批准发布').click();
  await expect(page.getByRole('alert')).toContainText('已不可用');
  await expect(reader(page, 'B')).not.toBeChecked();
  await expect(reader(page, 'A')).toHaveCount(0);
  await expect(button(page, '批准发布')).toBeDisabled();
  expect(skills.detail(owner, id).versions).toHaveLength(1);
  await reader(page, 'B').check();
  await button(page, '批准发布').click();
  await expect(revision(page)).toHaveValue('2');
  expect(skills.get(b.session, id)).toMatchObject({ version: 1 });
});

test('unavailable and reserved IDs leave the rule list reachable', async ({ page, library }) => {
  for (const id of ['agents', randomUUID()]) {
    await page.goto(library.url + '/#skills/' + id);
    await expect(page.getByRole('alert')).toContainText('无法加载');
    await expect(button(page, '预览发布')).toHaveCount(0);
    await page.getByRole('link', { name: '返回规则列表' }).click();
    await expect(page.getByRole('heading', { name: 'Prism 规则', exact: true })).toBeVisible();
  }
});

test.describe('MCP disabled', () => {
  test.use({ mcp: false });
  test('the setup entry copies preparation steps without fetching an agent directory or issuing a key', async ({ page, library }) => {
    const requests: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.startsWith('/api/v1/agents')) requests.push(request.method());
    });
    await page.addInitScript(() => {
      let value = '';
      Object.defineProperty(navigator, 'clipboard', { value: {
        writeText: async (text: string) => { value = text; },
        readText: async () => value,
      } });
    });
    await page.goto(library.url + '/#doc/' + library.parentId);
    await button(page, 'Agent 接入').click();
    const panel = page.getByRole('dialog');
    await button(page, '复制准备指令').click();
    await expect(button(page, '复制接入指令')).toHaveCount(0);
    await expect(button(page, '生成 API Key')).toHaveCount(0);
    await expect(panel.locator('code')).toHaveCount(0);
    const text = await page.evaluate(() => navigator.clipboard.readText());
    expect(text).toContain('Prism');
    expect(text).toContain('MCP');
    expect(text).not.toMatch(/https?:\/\/|\/mcp\b|Atlas|协作端/);
    expect(text.includes(library.parentId)).toBe(false);
    await page.keyboard.press('Escape');
    await page.getByLabel('语言').selectOption('en');
    await page.setViewportSize({ width: 360, height: 720 });
    await button(page, 'Agent connections').click();
    await button(page, 'Copy preparation instructions').click();
    const english = await page.evaluate(() => navigator.clipboard.readText());
    expect(english).toContain('MCP');
    expect(english).not.toMatch(/https?:\/\/|\/mcp\b|[\u4e00-\u9fff]/u);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    expect(requests).toEqual([]);
  });

  test('the owner can page through skills and keep a draft in a narrow dark English view', async ({ page, library }) => {
    const { docs: { skills }, owner, url } = library;
    for (let i = 0; i < 31; i++) skills.write(owner, null, { ...entry(), action: 'draft', name: '规则 ' + i });
    await page.goto(url);
    await expect(button(page, 'Agent 接入')).toBeVisible();
    await page.getByRole('link', { name: 'Prism 规则' }).click();
    await expect(page.locator('article li a')).toHaveCount(30);
    await button(page, '加载更多').click();
    await expect(page.locator('article li a')).toHaveCount(31);
    await page.getByRole('link', { name: '新建规则' }).click();
    await button(page, '填入项目复盘示例').click();
    page.once('dialog', dialog => dialog.dismiss());
    await page.getByRole('link', { name: '全局搜索' }).click();
    await expect(page).toHaveURL(url + '/#skills/new');
    await expect(field(page, '规则正文')).toHaveValue(/Prism/);
    await page.setViewportSize({ width: 360, height: 720 });
    await page.getByLabel('语言').selectOption('en');
    await page.getByLabel('Dark').click();
    await field(page, 'Skill body').fill('x'.repeat(320));
    await button(page, 'Save draft').click();
    await expect(select(page, 'Revision history')).toHaveValue('1');
    await expect(page.locator('article pre')).toHaveText('x'.repeat(320));
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const id = page.url().split('/').at(-1)!;
    expect(skills.detail(owner, id).entry).toMatchObject({ action: 'draft', agentIds: [], release: 0 });
    await page.getByRole('link', { name: 'Back to skills' }).click();
    const official = page.getByRole('region', { name: 'Official Prism skill' });
    await expect(official).toContainText('No installation is needed');
    await official.getByText('How clients use skills').click();
    await expect(button(page, 'Download official SKILL.md')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.route('**/api/v1/skills/' + officialSkill.skillId + '/export?*', route =>
      route.fulfill({ status: 409, json: { error: 'skill_changed' } }));
    await button(page, 'Download official SKILL.md').click();
    await expect(official.getByRole('alert')).toContainText('official skill version has changed');
    await expect(page.getByRole('link', { name: 'New skill' })).toBeVisible();
  });
});
