import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import type { LibraryPage } from '../../packages/contracts/dist/index.js';
import { Documents, OwnerAuth } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Library = {
  url: string;
  docs: Documents;
  owner: string;
  note: LibraryPage;
  target: LibraryPage;
  destination: LibraryPage;
  section: string;
  paragraph: string;
};

const test = base.extend<{ library: Library }>({
  library: async ({ context }, use) => {
    const storage = openMemoryStorage();
    const app = buildApp({ storage, webRoot: resolve('apps/web/dist') });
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
      const add = (title: string, markdown = '', parentId?: string) => docs.write(owner, null, {
        requestId: randomUUID(), baseVersion: 0, title, markdown, parentId,
      });
      const first = add('项目甲');
      const second = add('项目乙');
      const destination = add('归档');
      const original = add('安装复盘', '\uFEFF## 验证范围\r\n\r\n- 初次安装通过。\r\n- 仅在测试机 A 验证。', first.id);
      add(original.title, '另一个项目的内容。', second.id);
      const anchors = docs.references(owner, original.id).anchors;
      const section = anchors.find(a => a.label === '验证范围')!.id;
      const paragraph = anchors.find(a => a.label === '仅在测试机 A 验证。')!.id;
      const target = docs.write(owner, original.id, {
        requestId: randomUUID(), baseVersion: 1, markdown: '## 验证范围\n\n已补测设备 B。\n\n还需检查其他环境。',
      });
      const note = add('交接记录', '参照原文。');
      await use({ url, docs, owner, note, target, destination, section, paragraph });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const picker = (page: Page) => page.getByRole('dialog', { name: '插入文档链接' });
const body = (page: Page) => page.locator('article .markdown');
const highlighted = (page: Page) => body(page).locator('mark[data-prism-anchor]');

async function start(page: Page, library: Library, source = false) {
  await page.goto(library.url + '/#doc/' + library.note.id);
  await button(page, '编辑').click();
  if (source) await button(page, 'Markdown 源码').click();
  const editor = source ? page.getByLabel('文档正文') :
    page.getByRole('region', { name: '可视化正文' }).getByRole('textbox', { name: '编辑文本' }).first();
  await editor.fill('核对依据：');
  await page.keyboard.type('[[');
  await expect(picker(page)).toBeVisible();
  return editor;
}

test('visual insertion disambiguates equal titles by path and links to a pinned list paragraph', async ({ page, library }) => {
  const { note, target, paragraph, docs, owner, url } = library;
  await start(page, library);
  const dialog = picker(page);
  await dialog.getByLabel('按标题查找文档').fill(target.title);
  const options = dialog.getByRole('button').filter({ hasText: target.title });
  await expect(options).toHaveCount(2);
  await expect(options.filter({ hasText: '项目乙' })).toBeVisible();
  await options.filter({ hasText: '项目甲' }).click();
  await dialog.getByLabel('链接版本').selectOption('1');
  await dialog.getByLabel('引用位置').selectOption(paragraph);
  const caption = '证据 [A] *原句*';
  await dialog.getByLabel('链接文字').fill(caption);
  await dialog.getByRole('button', { name: '插入链接', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(docs.read(owner, note.id)).toEqual(note);
  await button(page, '保存').click();
  const hash = '#doc/' + target.id + '/revisions/1/anchors/' + paragraph;
  const link = body(page).getByRole('link', { name: caption, exact: true });
  await expect(link).toHaveAttribute('href', hash);
  expect(docs.read(owner, note.id).markdown).toBe('核对依据：[证据 \\[A\\] \\*原句\\*](' + hash + ')');
  await link.click();
  await expect(page).toHaveURL(url + '/' + hash);
  await expect(highlighted(page)).toHaveText('仅在测试机 A 验证。');
  await expect(highlighted(page)).toBeInViewport();
  await expect(body(page)).not.toContainText('已补测设备 B。');
  const backlinks = page.getByRole('region', { name: '反向链接' });
  await expect(backlinks).toContainText('引用本页第 1 版');
  await backlinks.getByRole('link', { name: /交接记录/ }).click();
  await expect(page).toHaveURL(url + '/#doc/' + note.id);
  await expect(link).toBeVisible();
});

test('source insertion retries lookup and keeps the live section linked through renaming and relocation', async ({ page, library }) => {
  const { target, destination, docs, owner, section, url } = library;
  await page.route(url => url.pathname === '/api/v1/documents/lookup', route => route.abort(), { times: 1 });
  const editor = await start(page, library, true);
  const dialog = picker(page);
  await dialog.getByRole('button', { name: '重试', exact: true }).click();
  const input = dialog.getByLabel('按标题查找文档');
  await input.fill(target.title);
  const first = dialog.getByRole('button').filter({ hasText: '项目甲' }).filter({ hasText: target.title });
  await expect(first).toBeVisible();
  await input.press('ArrowDown');
  await expect(first).toBeFocused();
  await page.keyboard.press('Enter');
  await dialog.getByLabel('引用位置').selectOption(section);
  await dialog.getByLabel('链接文字').fill('继续阅读');
  await dialog.getByRole('button', { name: '插入链接', exact: true }).click();
  const hash = '#doc/' + target.id + '/anchors/' + section;
  await expect(editor).toHaveValue('核对依据：[继续阅读](' + hash + ')');
  await button(page, '保存').click();
  const link = body(page).getByRole('link', { name: '继续阅读' });
  await expect(link).toHaveAttribute('href', hash);

  const title = '归档后的复盘';
  docs.write(owner, target.id, { requestId: randomUUID(), baseVersion: target.version, title });
  const parentId = destination.id;
  const { treeVersion, baseVersion, previewToken } = docs.tree.preview(owner, target.id, { parentId });
  docs.tree.apply(owner, target.id, 'move', {
    requestId: randomUUID(), treeVersion, baseVersion, previewToken, parentId, acceptExpansion: false,
  });
  await page.reload();
  await expect(page.getByRole('region', { name: '引用文档' })).toContainText(title);
  await expect(link).toHaveAttribute('href', hash);
  await link.click();
  await expect(page).toHaveURL(url + '/' + hash);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(title);
  await expect(page.getByRole('main').getByRole('link', { name: destination.title, exact: true })).toBeVisible();
  await expect(highlighted(page)).toHaveText('验证范围');
  await expect(body(page)).toContainText('已补测设备 B。');
});

test('missing references preserve author labels and never highlight a substitute paragraph', async ({ page, library }) => {
  const { note, target, paragraph, docs, owner, url } = library;
  const missing = '#doc/' + target.id + '/anchors/' + paragraph;
  docs.write(owner, note.id, {
    requestId: randomUUID(), baseVersion: 1, markdown: '[作者原句](' + missing + ') 与 [未知文档](#doc/missing)',
  });
  await page.goto(url + '/#doc/' + note.id);
  await expect(body(page)).toContainText('作者原句');
  await expect(body(page)).toContainText('引用位置不可用');
  await expect(body(page)).toContainText('未知文档');
  await expect(body(page)).toContainText('链接不可用');
  await expect(body(page).getByRole('link')).toHaveCount(0);
  await page.goto(url + '/' + missing);
  await expect(page.getByRole('alert')).toContainText('无法定位这个章节或段落');
  await expect(highlighted(page)).toHaveCount(0);
  await expect(body(page)).toContainText('已补测设备 B。');
});

test('cancel and retry never commit the draft or replace its typed brackets', async ({ page, library }) => {
  const { docs, owner, note } = library;
  const editor = await start(page, library, true);
  const dialog = picker(page);
  await dialog.getByLabel('按标题查找文档').fill('另一个条目');
  await expect(dialog.getByText('没有找到匹配的文档。')).toBeVisible();
  await page.keyboard.press('ControlOrMeta+s');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(editor).toHaveValue('核对依据：[[');
  await button(page, '插入文档链接').click();
  await dialog.getByRole('button', { name: '关闭链接选择窗口' }).click();
  await expect(editor).toHaveValue('核对依据：[[');
  expect(docs.read(owner, note.id)).toEqual(note);
});

test('the outline remains optional and supports live and fixed links when the clipboard is unavailable', async ({ page, library }) => {
  const { target, section, url } = library;
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  await page.route(url => url.pathname.endsWith('/references'), route => route.abort(), { times: 1 });
  await page.goto(url + '/#doc/' + target.id);
  await expect(body(page)).toContainText('已补测设备 B。');
  await page.getByRole('alert').getByRole('button', { name: '重试' }).click();
  await button(page, '目录').click();
  const outline = page.getByRole('navigation', { name: '目录' });
  const hash = '#doc/' + target.id;
  const address = outline.getByLabel('请选中并复制链接');
  await outline.getByRole('button', { name: '复制「验证范围」的最新版链接' }).click();
  await expect(address).toHaveValue(url + '/' + hash + '/anchors/' + section);
  await outline.getByRole('button', { name: '复制「验证范围」在第 2 版的固定链接' }).click();
  await expect(address).toHaveValue(url + '/' + hash + '/revisions/2/anchors/' + section);
  await outline.getByRole('button', { name: '复制「验证范围」在第 2 版的站内引用路径' }).click();
  await expect(address).toHaveValue(hash + '/revisions/2/anchors/' + section);
  await outline.getByRole('link', { name: /验证范围/ }).click();
  await expect(highlighted(page)).toHaveText('验证范围');
});

test('the reader recognizes only literal source paths, including references and full browser links', async ({ page, library }) => {
  const { docs, owner, url, note } = library;
  const source = docs.sources.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title: '资料', text: '原始摘录' });
  const path = '#source/' + source.id + '/snapshots/1';
  const encoded = path.replace('#', '&#35;');
  const markdown = ['[正常][ref]', '[完整](' + url + '/' + path + ')', '[实体](' + encoded + ')',
    '[完整实体](' + url + '/' + encoded + ')', '[ref]: ' + path].join('\n\n');
  docs.write(owner, note.id, { requestId: randomUUID(), baseVersion: 1, markdown });
  await page.goto(url + '/#doc/' + note.id);
  await expect(body(page).getByRole('link', { name: '完整', exact: true })).toHaveAttribute('href', path);
  await expect(body(page).getByRole('link', { name: '正常' })).toHaveAttribute('href', path);
  await expect(body(page).getByRole('link')).toHaveCount(2);
  await body(page).getByRole('link', { name: '正常' }).click();
  await expect(page.locator('article')).toContainText('原始摘录');
});

test('pasting the browser revision URL opens an internal pin and records a backlink', async ({ page, library }) => {
  const { target, note, url } = library;
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
  const path = '#doc/' + target.id + '/revisions/1';
  await page.goto(url + '/' + path);
  await button(page, '复制站内引用路径').click();
  await expect(page.getByRole('textbox', { name: '复制站内引用路径' })).toHaveValue(path);
  await button(page, '复制版本链接').click();
  const full = await page.getByRole('textbox', { name: '复制版本链接' }).inputValue();
  expect(full).toBe(url + '/' + path);
  await page.goto(url + '/#doc/' + note.id);
  await button(page, '编辑').click();
  await button(page, 'Markdown 源码').click();
  await page.getByLabel('文档正文').fill('[同实例](' + full + ') [外部](https://example.invalid/' + path + ')');
  await button(page, '保存').click();
  await expect(body(page).getByRole('link', { name: '同实例' })).toHaveAttribute('href', path);
  await expect(body(page).getByRole('link', { name: '外部' })).toHaveAttribute('target', '_blank');
  await body(page).getByRole('link', { name: '同实例' }).click();
  await expect(body(page)).toContainText('仅在测试机 A 验证。');
  await expect(page.getByRole('region', { name: '反向链接' })).toContainText(note.title);
});
