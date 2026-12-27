import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import { sourceLimits, type SourceWrite } from '../../packages/contracts/dist/index.js';
import { Agents, Documents, OwnerAuth, type AgentSession } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

const maxBytes = sourceLimits.chunkBytes + 128;
const sourceUrl = 'https://example.invalid/atlas.pdf';
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const link = (page: Page, name: string) => page.getByRole('link', { name, exact: true });
const file = (name: string, buffer: Buffer) => ({ name, buffer, mimeType: 'application/octet-stream' });
type Library = { url: string; owner: string; docs: Documents; reader: AgentSession; rootId: string };

const test = base.extend<{ library: Library }>({
  library: async ({ context }, use) => {
    const storage = openMemoryStorage();
    const app = buildApp({ storage, maxAttachmentBytes: maxBytes, localMcp: true, webRoot: resolve('apps/web/dist') });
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
      const root = docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title: '项目概览' });
      const reader = agents.authenticate(agents.create(owner, { name: 'B', rootId: root.id }).apiKey);
      await use({ url, owner, docs, reader, rootId: root.id });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

async function access(page: Page, current: string, next: string) {
  await button(page, '资料权限').click();
  const modal = page.getByRole('dialog', { name: '资料权限' });
  const level = modal.getByLabel('资料访问权限');
  await expect(level).toHaveValue(current);
  await expect(level.locator('option')).toHaveCount(2);
  await level.selectOption(next);
  await modal.getByRole('button', { name: '保存权限' }).click();
  await expect(modal.getByText('资料权限已保存。')).toBeVisible();
  await expect(level).toHaveValue(next);
  await page.keyboard.press('Escape');
}

test('a standalone source begins private and keeps original files and text across snapshots', async ({ page, library }) => {
  const { url, docs, owner, reader } = library;
  const external: string[] = [];
  await page.route('https://example.invalid/**', route => {
    external.push(route.request().url());
    return route.abort();
  });
  await page.goto(url);
  await link(page, '资料库').click();
  await link(page, '收录资料').click();
  await expect(page.getByText(/独立收录的资料默认仅自己可见/)).toBeVisible();
  await page.getByLabel('资料标题').fill('Atlas 测试报告');
  await page.getByLabel('来源链接').fill(sourceUrl);
  await page.getByLabel('原作者').fill('验证小组');
  await page.getByLabel('发布时间').fill('2026-12-12');
  const first = '第 12 页仅验证首次启动。\n<img src="https://example.invalid/private.png">';
  await page.getByLabel('资料正文').fill(first);
  const original = Buffer.from('合成附件\u0000\r\n原始内容');
  await page.getByLabel('选择附件').setInputFiles(file('原件.txt', original));
  await button(page, '保存资料').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Atlas 测试报告');
  const id = new URL(page.url()).hash.split('/')[1]!;
  expect(docs.sources.read(owner, id)).toMatchObject({ text: first, version: 1, documents: [] });
  expect(() => docs.sources.read(reader, id)).toThrow('missing');
  await expect(page.locator('article img')).toHaveCount(0);
  await expect(link(page, sourceUrl)).toHaveAttribute('rel', /noreferrer/);
  await access(page, 'none', 'read');
  expect(docs.sources.read(reader, id).text).toBe(first);

  await link(page, '追加快照').click();
  await expect(page.getByRole('textbox', { name: '资料正文' })).toHaveValue(first);
  await page.getByLabel('资料正文').fill('第 12 页补充升级验证。');
  await page.getByLabel('选择附件').setInputFiles(file('空文件.txt', Buffer.alloc(0)));
  await button(page, '保存快照').click();
  await expect(page.getByRole('region', { name: '资料正文' })).toHaveText('第 12 页补充升级验证。');
  await expect(button(page, '下载「空文件.txt」')).toBeVisible();
  expect(docs.sources.read(reader, id).attachments).toHaveLength(2);
  await link(page, '查看第 1 份快照').click();
  await expect(page).toHaveURL(url + '/#source/' + id + '/snapshots/1');
  await expect(page.getByRole('region', { name: '资料正文' })).toContainText('仅验证首次启动');
  await expect(button(page, '下载「空文件.txt」')).toHaveCount(0);
  const downloaded = page.waitForEvent('download');
  await button(page, '下载「原件.txt」').click();
  const result = await downloaded;
  expect(result.suggestedFilename()).toBe('原件.txt');
  expect((await readFile(await result.path())).equals(original)).toBe(true);
  await link(page, '查看最新快照（第 2 份）').click();
  await access(page, 'read', 'none');
  expect(() => docs.sources.read(reader, id, 1)).toThrow('missing');
  expect(external).toEqual([]);
});

test('upload limits, a lost chunk and a lost collection response keep one attachment and one source', async ({ page, library }) => {
  const { url, docs, owner } = library;
  await page.goto(url + '/#sources/new');
  await page.getByLabel('资料标题').fill('分块验证');
  const input = page.getByLabel('选择附件');
  await input.setInputFiles(file('过大.bin', Buffer.alloc(maxBytes + 1)));
  await expect(page.getByRole('alert')).toContainText('超过服务器限制');
  await expect(button(page, '保存资料')).toBeDisabled();
  const bytes = Buffer.alloc(maxBytes, 71);
  await input.setInputFiles(file('两块.bin', bytes));
  const chunks: string[] = [];
  await page.route(url => url.pathname.startsWith('/api/v1/uploads/'), async route => {
    chunks.push(route.request().url());
    if (chunks.length !== 2) return route.continue();
    await route.fetch();
    await route.abort();
  });
  const attempts: SourceWrite[] = [];
  await page.route(url + '/api/v1/sources', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    attempts.push(route.request().postDataJSON());
    if (attempts.length !== 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await button(page, '保存资料').click();
  await expect(page.getByRole('alert')).toContainText('未能完成附件上传');
  expect(docs.sources.list(owner).items).toHaveLength(0);
  await button(page, '保存资料').click();
  await expect(page.getByRole('alert')).toContainText('未能确认保存结果');
  await expect(page.getByLabel('资料标题')).toBeDisabled();
  await button(page, '重试保存').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('分块验证');
  expect(chunks).toHaveLength(3);
  expect(chunks[1]).toBe(chunks[2]);
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toEqual(attempts[1]);
  const list = docs.sources.list(owner);
  expect(list.items).toHaveLength(1);
  expect(docs.sources.read(owner, list.items[0]!.id).attachments).toMatchObject([{ name: '两块.bin', size: maxBytes }]);
});

test('deleting a repeated line in a source preserves untouched line endings', async ({ page, library }) => {
  const { url, docs, owner } = library;
  const { id } = docs.sources.write(owner, null, {
    title: '重复行', text: 'A\r\nA\nA\r', requestId: randomUUID(), baseVersion: 0,
  });
  await page.goto(url + '/#source/' + id + '/new');
  const field = page.getByLabel('资料正文');
  await field.focus();
  await field.press('Shift+ArrowDown');
  await field.press('Delete');
  await button(page, '保存快照').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('重复行');
  expect(docs.sources.read(owner, id).text).toBe('A\nA\r');
});

test('source undo after moving the caret leaves the first repeated line intact', async ({ page, library }) => {
  const { url, docs, owner } = library;
  const text = 'A\r\nA\nA\n';
  const { id } = docs.sources.write(owner, null, {
    title: '追加重复行', text, requestId: randomUUID(), baseVersion: 0,
  });
  await page.goto(url + '/#source/' + id + '/new');
  const field = page.getByLabel('资料正文');
  await field.focus();
  await field.evaluate(el => {
    if (el instanceof HTMLTextAreaElement) el.setSelectionRange(el.value.length, el.value.length);
  });
  await page.keyboard.insertText('A\n');
  await field.evaluate(el => {
    if (el instanceof HTMLTextAreaElement) el.setSelectionRange(0, 0);
  });
  await field.press('ControlOrMeta+z');
  await expect(field).toHaveValue('A\nA\nA\n');
  await page.keyboard.insertText('B');
  await button(page, '保存快照').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('追加重复行');
  expect(docs.sources.read(owner, id).text).toBe(text + 'B');
});

test('undo of a typing group restores the selected line even if an intermediate edit displayed the same text', async ({ page, library }) => {
  const { url, docs, owner } = library;
  const text = 'A\r\nA\n';
  const { id } = docs.sources.write(owner, null, {
    title: '合并撤销', text, requestId: randomUUID(), baseVersion: 0,
  });
  await page.goto(url + '/#source/' + id + '/new');
  const field = page.getByLabel('资料正文');
  await field.focus();
  await field.evaluate(el => {
    if (el instanceof HTMLTextAreaElement) el.setSelectionRange(0, 2);
  });
  await page.keyboard.type('A');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Z');
  // Chromium may group all three inputs or split them at the line break.
  for (let i = 0; i < 3; i++) {
    await field.press('ControlOrMeta+z');
    if (await field.evaluate(el => el instanceof HTMLTextAreaElement && el.selectionStart === 0 && el.selectionEnd === 2)) break;
  }
  await expect(field).toHaveValue('A\nA\n');
  await expect(field).toHaveJSProperty('selectionEnd', 2);
  await expect(field).toHaveJSProperty('selectionStart', 0);
  await page.getByLabel('资料标题').fill('保存撤销结果');
  await button(page, '保存快照').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('保存撤销结果');
  expect(docs.sources.read(owner, id).text).toBe(text);
});

test('a changed snapshot needs review, preserves draft edits and keeps concurrent author changes', async ({ page, library }) => {
  const { url, docs, owner } = library;
  const initial = { title: '验证文档', author: '甲', text: '初版', url: sourceUrl };
  const { id } = docs.sources.write(owner, null, { ...initial, requestId: randomUUID(), baseVersion: 0 });
  await page.goto(url + '/#source/' + id + '/new');
  await page.getByLabel('资料正文').fill('我写的补充');
  docs.sources.write(owner, id, { ...initial, author: '乙', text: '并发修改', requestId: randomUUID(), baseVersion: 1 });
  await button(page, '保存快照').click();
  await expect(page.getByRole('alert')).toContainText('草稿已保留');
  await expect(page.getByText('并发修改', { exact: true })).toBeVisible();
  await expect(button(page, '保存快照')).toBeDisabled();
  await page.getByRole('button', { name: /以最新版为基准继续编辑/ }).click();
  await expect(page.getByLabel('资料正文')).toHaveValue('我写的补充');
  await expect(page.getByLabel('原作者')).toHaveValue('乙');
  await button(page, '保存快照').click();
  await expect(page.getByRole('region', { name: '资料正文' })).toHaveText('我写的补充');
  expect(docs.sources.read(owner, id)).toMatchObject({ version: 3, author: '乙', text: '我写的补充' });
  await page.getByRole('article').getByRole('link', { name: '资料库' }).click();
  await page.getByLabel('搜索资料').fill('并发修改');
  await expect(page.getByText('没有匹配的资料')).toBeVisible();
  await page.getByLabel('搜索资料').fill('我写的补充');
  await expect(page.getByRole('article').getByRole('link', { name: /验证文档/ })).toBeVisible();
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sources');
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
});

test('duplicate collection never changes independent access or links and dismissal keeps the draft', async ({ page, library }) => {
  const { url, docs, owner, rootId, reader } = library;
  const { id } = docs.sources.write(owner, null, {
    title: '来源已记录', url: sourceUrl, requestId: randomUUID(), baseVersion: 0,
  });
  await page.goto(url + '/#sources/new/' + rootId);
  await expect(page.getByText(/首次收录会关联「项目概览」/)).toBeVisible();
  await page.getByLabel('资料标题').fill('第二次记录');
  await page.getByLabel('来源链接').fill(sourceUrl + '#page=12');
  await button(page, '保存资料').click();
  await expect(page.getByRole('alert')).toContainText('已收录');
  await expect(link(page, '在新标签页查看已有资料')).toHaveAttribute('href', '#source/' + id);
  expect(docs.sources.read(owner, id)).toMatchObject({ version: 1, documents: [] });
  expect(() => docs.sources.read(reader, id)).toThrow('missing');
  page.once('dialog', dialog => dialog.dismiss());
  await button(page, '取消').click();
  await expect(page.getByLabel('资料标题')).toHaveValue('第二次记录');
  page.once('dialog', dialog => dialog.accept());
  await button(page, '取消').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('项目概览');
});
