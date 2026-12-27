import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import { Documents, OwnerAuth } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Library = { url: string; originalTarget: string; target: string; edit: (markdown: string) => Promise<() => string> };
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const visual = (page: Page) => page.getByRole('region', { name: '可视化正文' });
const picker = (page: Page) => page.getByRole('dialog', { name: '插入文档链接' });

const test = base.extend<{ library: Library }>({
  library: async ({ page, context }, use) => {
    const storage = openMemoryStorage();
    const app = buildApp({ storage, webRoot: resolve('apps/web/dist') });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const auth = new OwnerAuth(storage.auth);
      const session = await auth.authenticate('setup', {
        username: 'tester', password: randomUUID(), code: auth.issueCode('setup'),
      });
      if (typeof session === 'string') throw new Error('Fixture setup failed');
      await context.addCookies([{ name: 'prism_test_session', value: session.token, url }]);
      const docs = new Documents(storage.documents);
      const owner = storage.auth.owner()!.id;
      const add = (title: string, markdown: string) =>
        docs.write(owner, null, { title, markdown, requestId: randomUUID(), baseVersion: 0 });
      const originalTarget = '#doc/' + add('初始依据', '初始内容').id;
      const target = '#doc/' + add('引用目标', '合成内容').id;
      await use({
        url, originalTarget, target,
        async edit(markdown) {
          const doc = add('编辑样本', markdown);
          await page.goto(url + '/#doc/' + doc.id);
          await button(page, '编辑').click();
          await expect(visual(page)).toBeVisible();
          return () => docs.read(owner, doc.id).markdown;
        },
      });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

async function selectText(page: Page, text: string) {
  const leaf = visual(page).getByRole('textbox', { name: '编辑文本' }).filter({ hasText: text });
  await leaf.click();
  await leaf.evaluate((element, value) => {
    const node = element.firstChild!;
    const start = node.textContent!.indexOf(value);
    window.getSelection()!.setBaseAndExtent(node, start, node, start + value.length);
  }, text);
}

async function insert(page: Page) {
  await picker(page).getByRole('button', { name: /引用目标/ }).click();
  await picker(page).getByRole('button', { name: '插入链接', exact: true }).click();
  await expect(picker(page)).toHaveCount(0);
}

test('format toggles preserve enclosing marks and refuse partial removal or a different heading level', async ({ page, library }) => {
  const original = '### 结论\n\n**完整粗体**';
  await library.edit(original);
  await selectText(page, '结论');
  await button(page, '二级标题').click();
  await expect(page.getByRole('status')).toContainText('请选中');
  await expect(visual(page).locator('h3')).toHaveText('结论');
  await selectText(page, '粗体');
  await button(page, '加粗').click();
  await expect(page.getByRole('status')).toContainText('请选中');
  await expect(visual(page).locator('strong')).toHaveText('完整粗体');
  await selectText(page, '完整粗体');
  await button(page, '斜体').click();
  await expect(visual(page).locator('em strong, strong em')).toHaveText('完整粗体');
  await selectText(page, '完整粗体');
  await button(page, '斜体').click();
  await button(page, 'Markdown 源码').click();
  await expect(page.getByLabel('文档正文')).toHaveValue(original);
});

test('whole heading, strong and emphasis nodes can be removed without touching adjacent source', async ({ page, library }) => {
  const read = await library.edit('## 结论\r\n\r\n**范围** 与 _条件_。\n\n`保留代码`');
  for (const [text, command] of [['结论', '二级标题'], ['范围', '加粗'], ['条件', '斜体']] as const) {
    await selectText(page, text);
    await button(page, command).click();
  }
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  expect(read()).toBe('结论\r\n\r\n范围 与 条件。\n\n`保留代码`');
});

test('link labels open the exact source span and contain no editable descendants', async ({ page, library }) => {
  const inline = '[**原始依据**](' + library.target + ')';
  const reference = '[固定别名][ref]';
  const markdown = '引文\r\n\r\n' + inline + ' 与 ' + reference + '\n\n[ref]: ' + library.target;
  const read = await library.edit(markdown);
  for (const [label, raw] of [['原始依据', inline], ['固定别名', reference]] as const) {
    const fragment = visual(page).getByRole('button', { name: label, exact: true });
    await expect(fragment.locator('[contenteditable]')).toHaveCount(0);
    await fragment.click();
    const source = page.getByLabel('文档正文');
    await expect(source).toBeFocused();
    await expect.poll(() => source.evaluate(element => element instanceof HTMLTextAreaElement
      ? element.value.slice(element.selectionStart, element.selectionEnd) : '')).toBe(raw);
    await button(page, '可视化编辑').click();
  }
  expect(read()).toBe(markdown);
});

test('inserting a document link preserves existing source, absolute and external links', async ({ page, library }) => {
  const markdown = [
    '[原始引文](#source/source1/snapshots/1)',
    '[固定引文](' + library.url + '/' + library.target + '/revisions/1)',
    '[外部引文](https://example.invalid/ref)',
    '[间接引文][ref]',
    '[ref]: #source/source1',
  ].join('\n\n');
  const read = await library.edit(markdown);
  await button(page, 'Markdown 源码').click();
  const body = page.getByLabel('文档正文');
  for (const label of ['原始', '固定', '外部', '间接']) {
    const caret = markdown.indexOf(label) + label.length;
    await body.focus();
    await body.evaluate((element, index) => {
      if (element instanceof HTMLTextAreaElement) element.setSelectionRange(index, index);
    }, caret);
    await button(page, '插入文档链接').click();
    await insert(page);
    await expect(page.getByRole('alert')).toContainText('请移出已有链接');
    await expect(body).toHaveValue(markdown);
  }
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  expect(read()).toBe(markdown);
});

test('source insertion protects the active definition and can replace an unused duplicate', async ({ page, library }) => {
  const first = '[r]: ' + library.originalTarget;
  const duplicate = '[r]: https://example.invalid/other';
  const markdown = ['[依据][r]', first, duplicate].join('\n\n');
  const read = await library.edit(markdown);
  await button(page, 'Markdown 源码').click();
  const body = page.getByLabel('文档正文');
  async function replaceDefinition(definition: string) {
    await body.focus();
    await body.evaluate((element, text) => {
      if (!(element instanceof HTMLTextAreaElement)) throw new Error('Expected the Markdown editor');
      const start = element.value.indexOf(text);
      element.setSelectionRange(start, start + text.length);
    }, definition);
    await button(page, '插入文档链接').click();
    await insert(page);
  }
  await replaceDefinition(first);
  await expect(page.getByRole('alert')).toContainText('请移出已有链接');
  await expect(body).toHaveValue(markdown);
  await replaceDefinition(duplicate);
  const expected = markdown.replace(duplicate, '[引用目标](' + library.target + ')');
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(body).toHaveValue(expected);
  await button(page, '保存').click();
  const article = page.locator('article .markdown');
  await expect(article.getByRole('link', { name: '依据', exact: true })).toHaveAttribute('href', library.originalTarget);
  await expect(article.getByRole('link', { name: '引用目标', exact: true })).toHaveAttribute('href', library.target);
  expect(read()).toBe(expected);
});

for (const method of ['empty paragraph', 'no selection', 'typed brackets']) {
  test('appending a link preserves the closing fence and one blank line via ' + method, async ({ page, library }) => {
    const markdown = '~~~md\r\n围栏内容\r\n~~~';
    const read = await library.edit(markdown);
    if (method === 'empty paragraph') {
      await button(page, '新增段落').click();
      await button(page, '插入文档链接').click();
      await expect(picker(page)).toBeVisible();
      await page.keyboard.press('Escape');
      await button(page, 'Markdown 源码').click();
      await expect(page.getByLabel('文档正文')).toHaveValue(markdown.replaceAll('\r\n', '\n'));
      await button(page, '可视化编辑').click();
    }
    if (method === 'no selection') await page.getByLabel('文档标题').focus();
    else await button(page, '新增段落').click();
    if (method === 'typed brackets') await page.keyboard.type('[[');
    else await button(page, '插入文档链接').click();
    await insert(page);
    await expect(visual(page).locator('pre code')).toHaveText('围栏内容');
    await expect(visual(page).getByRole('button', { name: '引用目标', exact: true })).toBeVisible();
    expect(read()).toBe(markdown);
    await button(page, '保存').click();
    await expect(page.locator('article .markdown').getByRole('link', { name: '引用目标' })).toHaveAttribute('href', library.target);
    expect(read()).toBe(markdown + '\r\n\r\n[引用目标](' + library.target + ')');
  });
}
