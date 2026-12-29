import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import type { IssuedKey, LibraryPage } from '../../packages/contracts/dist/index.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Library = {
  url: string; docs: Documents; owner: string; agents: Agents; root: LibraryPage;
  add: (title: string, parentId?: string, markdown?: string) => LibraryPage;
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
      if (typeof session === 'string') throw new Error('Owner setup failed');
      await context.addCookies([{ name: 'prism_agent_test_session', value: session.token, url }]);
      const owner = storage.auth.owner()!.id;
      const docs = new Documents(storage.documents);
      const agents = new Agents(storage.agents);
      const add = (title: string, parentId?: string, markdown = '') => docs.write(owner, null, {
        requestId: randomUUID(), baseVersion: 0, title, parentId, markdown,
      });
      await use({ url, docs, agents, owner, add, root: add('Atlas', undefined, '实测机器 A') });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

function client({ agents, root, owner }: Library, access = 'suggest') {
  const { apiKey, connection } = agents.create(owner, { rootId: root.id, access, name: '审阅助手' });
  return { actor: agents.authenticate(apiKey), id: connection.id };
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

test('same-name connections have separate scope, attribution and revocation even on narrow screens', async ({ page, library }) => {
  const { docs, owner, root, url, add } = library;
  const a = client(library, 'write');
  const b = client(library, 'write');
  const label = (id: string) => '审阅助手 · ' + id.slice(0, 8);
  const first = add('Report', root.id);
  docs.write(a.actor, first.id, { baseVersion: 1, requestId: randomUUID(), append: 'Tested' });
  const extra = add('Boreal');
  const permissions = docs.tree.permissions(owner, extra.id);
  docs.tree.apply(owner, extra.id, 'permissions', {
    requestId: randomUUID(), agentId: a.id, setting: 'read', baseVersion: 1, treeVersion: permissions.treeVersion,
  });
  const source = docs.sources.write(owner, null, {
    title: 'Report PDF', text: 'Synthetic', baseVersion: 0, requestId: randomUUID(), documentId: extra.id, documentVersion: 1,
  });
  const skill = { name: 'Review checklist', description: 'Review', body: 'Check the evidence.' };
  const published = docs.skills.write(owner, null, {
    ...skill, requestId: randomUUID(), action: 'publish', agentIds: [a.id], baseVersion: 0,
  });
  docs.skills.write(owner, published.id, {
    ...skill, name: 'Private draft', requestId: randomUUID(), action: 'draft', baseVersion: 1,
  });
  await page.goto(url + '/#changes');
  const author = page.getByRole('combobox', { name: '修改者' });
  await expect(author.getByRole('option', { name: 'Agent · ' + label(a.id) })).toHaveCount(1);
  await expect(author.getByRole('option', { name: 'Agent · ' + label(b.id) })).toHaveCount(1);
  await author.selectOption(a.id);
  await expect(page.locator('article li')).toHaveCount(1);
  await expect(page.locator('article li')).toContainText(label(a.id));
  await button(page, 'Agent 接入').click();
  const panel = page.getByRole('dialog');
  const row = (id: string) => panel.getByRole('group', { name: label(id), exact: true });
  await row(a.id).getByRole('button', { name: '当前授权' }).click();
  const scope = panel.getByRole('region', { name: '当前授权' });
  await expect(scope).toContainText('可读文档 · 3 篇');
  await expect(scope).toContainText('1 篇子页继承');
  await expect(scope).toContainText('Review checklist · ' + published.id.slice(0, 8) + ' · 发布版 1');
  await expect(scope).not.toContainText('Private draft');
  await expect(scope.getByRole('link', { name: /Report PDF/ })).toHaveAttribute('href', '#source/' + source.id);
  await expect(scope.getByRole('link', { name: /Boreal/ })).toHaveAttribute('href', '#doc/' + extra.id);
  docs.tree.apply(owner, extra.id, 'permissions', {
    requestId: randomUUID(), agentId: a.id, setting: 'inherit', baseVersion: 1,
    treeVersion: docs.tree.permissions(owner, extra.id).treeVersion,
  });
  await button(page, '刷新授权').click();
  await expect(scope).toContainText('可读文档 · 2 篇');
  await expect(scope).not.toContainText('Boreal');
  await expect(scope).toContainText('Report PDF');
  await row(b.id).getByRole('button', { name: '当前授权' }).click();
  await expect(scope).toContainText('独立资料 · 0 份');
  await expect(scope).toContainText('已发布给此连接的规则 · 0 条');
  await page.keyboard.press('Escape');
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 740 });
  await button(page, 'Agent connections').click();
  await row(a.id).getByRole('button', { name: 'Current access' }).click();
  await expect(row(a.id)).toContainText('Independent sources · 1');
  expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  const prompt = page.waitForEvent('dialog');
  const revoke = row(a.id).getByRole('button', { name: 'Revoke' }).click();
  const confirmation = await prompt;
  const message = confirmation.message();
  await confirmation.accept();
  await revoke;
  expect(message).toContain(label(a.id));
  await expect(row(a.id)).toContainText('Revoked');
  await expect(row(a.id).getByRole('region')).toHaveCount(0);
  expect(() => a.actor.authorize()).toThrow('unauthorized');
  expect(docs.read(b.actor, root.id).title).toBe('Atlas');
});

test('the home list includes deep pages once and change filters compare exactly the selected previous and next revisions', async ({ page, library }) => {
  const { docs, root, add, owner, url } = library;
  const parent = add('发布验证', root.id);
  const child = add('复盘报告', parent.id, '原始条件');
  const { actor, id } = client(library, 'write');
  docs.write(actor, child.id, { baseVersion: 1, requestId: randomUUID(), append: '\n\n新增证据' });
  const latest = docs.write(actor, child.id, { baseVersion: 2, requestId: randomUUID(), append: '\n\n补充说明' });
  docs.write(owner, root.id, { requestId: randomUUID(), baseVersion: 1, title: 'Atlas 项目' });
  await page.goto(url);
  const recent = page.getByRole('region', { name: '最近更新' });
  const row = recent.getByRole('listitem').filter({ hasText: '复盘报告' });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Atlas 项目 / 发布验证');
  await expect(row).toContainText('审阅助手');
  await expect(row).toContainText('第 3 版');
  await expect(row.locator('time')).toHaveAttribute('datetime', new Date(latest.updatedAt).toISOString());
  await recent.getByRole('link', { name: '查看全部变更' }).click();
  await expect(page).toHaveURL(url + '/#changes');
  const feed = page.getByRole('region', { name: '变更记录' });
  const rows = feed.getByRole('listitem');
  await page.getByRole('combobox', { name: '修改者' }).selectOption(id);
  await expect(rows).toHaveCount(2);
  await button(page, '比较第 1 版与第 2 版').click();
  const comparison = rows.filter({ hasText: '结束比较' });
  await expect(comparison).toContainText('原始条件');
  await expect(comparison).toContainText('新增证据');
  await expect(comparison).not.toContainText('补充说明');
  await page.getByRole('combobox', { name: '修改者' }).selectOption('owner');
  await button(page, '选择文档范围').click();
  const picker = page.getByRole('dialog');
  await picker.getByRole('searchbox').fill('复盘报告');
  await picker.getByRole('button').filter({ hasText: '复盘报告' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('tester');
  await expect(rows.first()).toContainText('第 1 版');
  await rows.first().getByRole('link', { name: '打开最新版「复盘报告」' }).click();
  await expect(page).toHaveURL(url + '/#doc/' + child.id);
  await expect(page.getByText('补充说明', { exact: true })).toBeVisible();
});

test('removing a change-page boundary reloads the first page with the same author filter', async ({ page, library }) => {
  const { url, docs, root, owner } = library;
  const { actor, id } = client(library, 'create');
  for (let i = 1; i <= 23; i++) {
    docs.write(actor, null, { title: 'Report ' + i, parentId: root.id, baseVersion: 0, requestId: randomUUID() });
  }
  await page.goto(url + '/#changes');
  const author = page.getByRole('combobox', { name: '修改者' });
  const filtered = page.waitForResponse(response => new URL(response.url()).searchParams.get('authorId') === id);
  await author.selectOption(id);
  await filtered;
  const feed = page.getByRole('region', { name: '变更记录' });
  const rows = feed.getByRole('listitem');
  await expect(rows).toHaveCount(20);
  const last = docs.reviews.changes(owner, { authorId: id, limit: '20' }).items.at(-1)!;
  await expect(rows.last().getByRole('link').first()).toHaveAttribute('href', '#doc/' + last.documentId);
  const { operation, treeVersion, sourceVersion, baseVersion, previewToken } = docs.trash.preview(owner, last.documentId, 'trash');
  docs.trash.apply(owner, last.documentId, {
    operation, treeVersion, sourceVersion, baseVersion, previewToken, requestId: randomUUID(),
  });
  await button(page, '加载更多变更').click();
  await expect(feed.getByRole('status')).toContainText('已重新加载第一页');
  await expect(author).toHaveValue(id);
  await expect(rows).toHaveCount(20);
  await button(page, '加载更多变更').click();
  await expect(rows).toHaveCount(22);
  await expect(feed.locator('a[href="#doc/' + last.documentId + '"]')).toHaveCount(0);
});

test('change pages retain their cursor and owner filters in a narrow English view', async ({ page, library }) => {
  const { url, docs, root, owner } = library;
  for (let version = 1; version < 23; version++) {
    docs.write(owner, root.id, { baseVersion: version, requestId: randomUUID(), title: '修订记录 ' + version });
  }
  await page.setViewportSize({ width: 375, height: 780 });
  await page.goto(url + '/#changes');
  await page.getByRole('combobox', { name: '语言' }).selectOption('en');
  await button(page, 'Dark').click();
  await page.getByRole('combobox', { name: 'Author' }).selectOption('owner');
  const feed = page.getByRole('region', { name: 'Change log' });
  await expect(feed.getByRole('listitem')).toHaveCount(20);
  await button(page, 'Load more changes').click();
  await expect(feed.getByRole('listitem')).toHaveCount(23);
  await expect(feed.getByRole('listitem').last()).toContainText('Atlas');
  expect(await feed.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test('confirmation retries reuse the request and remain attached to one version across edits and restores', async ({ page, library }) => {
  const { url, docs, owner, root } = library;
  const requests: string[] = [];
  await page.route('**/documents/*/confirm', async route => {
    requests.push(route.request().postData()!);
    if (requests.length !== 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  page.on('dialog', dialog => dialog.accept());
  const current = url + '/#doc/' + root.id;
  await page.goto(current);
  await button(page, '确认第 1 版').click();
  await button(page, '重试确认第 1 版').click();
  await expect(page.getByText(/本版已确认/)).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[0]).toBe(requests[1]);
  const timestamp = docs.read(owner, root.id).confirmedAt;
  expect(timestamp).toBeGreaterThan(0);
  docs.write(owner, root.id, { requestId: randomUUID(), baseVersion: 1, markdown: '更正后' });
  await page.reload();
  await expect(button(page, '确认第 2 版')).toBeVisible();
  docs.restore(owner, root.id, { requestId: randomUUID(), baseVersion: 2, sourceVersion: 1 });
  await button(page, '确认第 2 版').click();
  await expect(page.getByRole('alert')).toContainText('重新核对');
  await button(page, '刷新记录').click();
  await expect(button(page, '确认第 3 版')).toBeVisible();
  expect(docs.read(owner, root.id).confirmedAt).toBeUndefined();
  expect(docs.revision(owner, root.id, '1').confirmedAt).toBe(timestamp);
  await page.goto(current + '/revisions/1');
  await expect(page.getByText('已确认', { exact: true }).first()).toBeVisible();
});

test('suggest-only API keys show their distinct capability and a retry accepts a new child once without confirmation', async ({ page, library }) => {
  const { url, agents, docs, owner, root } = library;
  await page.goto(url + '/#doc/' + root.id);
  await button(page, '授权 Agent').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('radio', { name: /精确替换当前版的段落.*移除可读引文.*替换附件.*资料修订权/ })).toBeVisible();
  await dialog.getByLabel('连接名称').fill('计划助手');
  await dialog.getByRole('radio', { name: /仅建议/ }).check();
  const created = page.waitForResponse(response => response.url().endsWith('/agents') && response.request().method() === 'POST');
  await button(page, '生成 API Key').click();
  const response = await created;
  expect(response.request().postDataJSON()).toEqual({ rootId: root.id, access: 'suggest', name: '计划助手' });
  const key = await response.json() as IssuedKey;
  expect(key.connection).toMatchObject({ access: 'read', suggestOnly: true });
  const agentLabel = '计划助手 · ' + key.connection.id.slice(0, 8);
  await expect(dialog).toContainText(agentLabel);
  await expect(dialog.getByText(/权限上限为仅建议/)).toBeVisible();
  await button(page, '已保存密钥').click();
  await expect(dialog.getByText(/权限上限为仅建议/)).toBeVisible();
  await button(page, '当前授权').click();
  await expect(dialog.getByRole('region', { name: '当前授权' })).toContainText('可见入口 · 仅建议');
  await page.keyboard.press('Escape');
  await page.route('https://example.invalid/**', route => route.abort());
  const actor = agents.authenticate(key.apiKey);
  const { submissionId } = docs.reviews.submit(actor, { requestId: randomUUID(), documentId: root.id, baseVersion: 1,
    kind: 'child', title: '候选页面', markdown: '<img src="https://example.invalid/secret"> 文档内容' });
  const attempts: string[] = [];
  await page.route('**/proposals/' + submissionId, async route => {
    attempts.push(route.request().postData()!);
    if (attempts.length !== 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await page.getByRole('link', { name: '建议审核', exact: true }).click();
  await expect(page.locator('article li')).toContainText(agentLabel);
  await expect(page.locator('article pre')).toContainText('example.invalid');
  await expect(page.locator('article img')).toHaveCount(0);
  page.on('dialog', dialog => dialog.accept());
  await button(page, '采纳建议').click();
  await button(page, '重试采纳').click();
  const result = page.getByRole('link', { name: '查看采纳后的第 1 版' });
  await expect(result).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toBe(attempts[1]);
  const items = docs.list(owner, { parentId: root.id }).items;
  expect(items).toHaveLength(1);
  expect(docs.read(owner, items[0]!.id)).toMatchObject({ title: '候选页面', agentName: '计划助手' });
  expect(docs.read(owner, items[0]!.id).confirmedAt).toBeUndefined();
  await button(page, '已采纳').click();
  await expect(page.locator('article li')).toHaveCount(1);
  await page.getByRole('link', { name: '查看采纳后的第 1 版' }).click();
  await expect(page.getByText('本版未确认')).toBeVisible();
});

test('accepting one paragraph preserves unrelated text, prior confirmation and the contributing agent', async ({ page, library }) => {
  const { docs, owner, root, add, url } = library;
  const { actor } = client(library);
  const report = add('验收记录', root.id, '原始范围\r\n\r\n保留这段。');
  const original = docs.reviews.confirm(owner, report.id, { requestId: randomUUID(), baseVersion: 1 });
  const anchor = docs.references(actor, report.id).anchors.find(item => item.kind === 'paragraph')!;
  docs.reviews.submit(actor, { requestId: randomUUID(), documentId: report.id, baseVersion: 1,
    kind: 'paragraph', anchorId: anchor.id, markdown: '仅复验机器 A。' });
  await page.setViewportSize({ width: 390, height: 780 });
  await page.goto(url + '/#proposals');
  await expect(page.locator('article pre')).toHaveText(['原始范围', '仅复验机器 A。']);
  page.once('dialog', dialog => dialog.dismiss());
  await button(page, '采纳建议').click();
  expect(docs.read(owner, report.id).version).toBe(1);
  page.once('dialog', dialog => dialog.accept());
  await button(page, '采纳建议').click();
  await expect(page.getByRole('link', { name: '查看采纳后的第 2 版' })).toBeVisible();
  const latest = docs.read(owner, report.id);
  expect(latest).toMatchObject({ version: 2, agentName: '审阅助手', markdown: '仅复验机器 A。\r\n\r\n保留这段。' });
  expect(latest.confirmedAt).toBeUndefined();
  expect(docs.revision(owner, report.id, '1').confirmedAt).toBe(original.confirmedAt);
  await page.goto(url + '/#changes');
  const entry = page.locator('article li').filter({ hasText: '采纳建议' });
  await expect(entry).toContainText('审阅助手');
  await entry.getByRole('button', { name: '比较第 1 版与第 2 版' }).click();
  await expect(entry).toContainText('原始范围');
  await expect(entry).toContainText('仅复验机器 A。');
});

test('paragraph review shows both texts and rejects stale or revoked proposals without amending the document', async ({ page, library }) => {
  const { docs, root, owner, agents, url } = library;
  const { actor, id } = client(library);
  const anchor = docs.references(actor, root.id).anchors.find(item => item.kind === 'paragraph')!;
  const submit = (markdown: string) => docs.reviews.submit(actor, { requestId: randomUUID(), documentId: root.id,
    baseVersion: 1, kind: 'paragraph', anchorId: anchor.id, markdown });
  submit('候选段落');
  await page.goto(url + '/#proposals');
  await expect(page.locator('article pre')).toHaveText(['实测机器 A', '候选段落']);
  await expect(button(page, '采纳建议')).toBeEnabled();
  docs.write(owner, root.id, { baseVersion: 1, requestId: randomUUID(), markdown: '新的实测范围' });
  page.on('dialog', dialog => dialog.accept());
  await button(page, '采纳建议').click();
  await expect(page.getByRole('alert')).toContainText('核对最新列表');
  await expect(button(page, '采纳建议')).toBeDisabled();
  await button(page, '拒绝建议').click();
  await expect(page.getByRole('status').filter({ hasText: '已拒绝' })).toBeVisible();
  docs.reviews.submit(actor, { requestId: randomUUID(), documentId: root.id, baseVersion: 2,
    kind: 'child', title: '撤权后不可用', markdown: '待审核' });
  agents.revoke(owner, id);
  await button(page, '刷新建议').click();
  await expect(page.getByText('新增子文档「撤权后不可用」')).toBeVisible();
  await expect(button(page, '采纳建议')).toBeDisabled();
  await button(page, '拒绝建议').click();
  await button(page, '已拒绝').click();
  await expect(page.locator('article li')).toHaveCount(2);
  expect(docs.read(owner, root.id)).toMatchObject({ version: 2, markdown: '新的实测范围' });
  expect(docs.list(owner, { parentId: root.id }).items).toEqual([]);
});
