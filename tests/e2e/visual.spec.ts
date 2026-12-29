import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import type { LibraryPage, PageWrite } from '../../packages/contracts/dist/index.js';
import { Documents, OwnerAuth } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

type Library = {
  url: string;
  add: (title: string, markdown: string) => LibraryPage;
  read: (id: string) => LibraryPage;
};

const test = base.extend<{ library: Library }>({
  library: async ({ context }, use) => {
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
      const owner = storage.auth.owner()!.id;
      const docs = new Documents(storage.documents);
      await use({
        url, read: id => docs.read(owner, id),
        add: (title, markdown) => docs.write(owner, null, { title, markdown, baseVersion: 0, requestId: randomUUID() }),
      });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
const visual = (page: Page) => page.getByRole('region', { name: '可视化正文', exact: true });
const editable = '[contenteditable="plaintext-only"]';
const leaf = (page: Page, tag: string, text: string) =>
  visual(page).locator(tag + ' ' + editable).filter({ hasText: text });

async function edit(page: Page, library: Library, doc: LibraryPage) {
  await page.goto(library.url + '/#doc/' + doc.id);
  await button(page, '编辑').click();
  await expect(visual(page)).toBeVisible();
}

const mixed = [
  '## 验证范围\r\n\r\n',
  '所有设备均验证通过。\n\n',
  '**检查结论**  保留行内代码 `run_once()`。  \r\n下一行保留。\r\n\r\n',
  '- [x] 首次启动\n- 升级安装\n\n',
  '| 平台 | 结果 |\r\n| :--- | ---: |\r\n| macOS | 待复核 |\n\n',
  ':::custom {#local}\r{{unknown:  保留原样}}\r:::\r\r',
  '~~~custom\r\n  untouched  \r\n~~~\r\n\r\n',
  '![示意](https://example.invalid/image.png)\n\n',
  '<img src="https://example.invalid/raw.png">\n\n',
  '<script>document.documentElement.dataset.executed = "yes"</script>\n\n',
  '尾行无换行。',
].join('');

test('switching visual, source and preview is read-only and never executes HTML or fetches external images', async ({ page, library }) => {
  const doc = library.add('Atlas', mixed);
  const external: string[] = [];
  const writes: string[] = [];
  await page.route('https://example.invalid/**', route => {
    external.push(route.request().url());
    return route.abort();
  });
  page.on('request', request => {
    if (['POST', 'PATCH'].includes(request.method())) writes.push(request.method());
  });
  await edit(page, library, doc);
  await expect(visual(page).locator('img, script')).toHaveCount(0);
  await button(page, 'Markdown 源码').click();
  // Browsers normalize textarea newlines. The persisted source below must remain byte-for-byte intact.
  await expect(page.getByLabel('文档正文')).toHaveValue(mixed.replace(/\r\n?/g, '\n'));
  await button(page, '预览').click();
  await expect(page.getByRole('table')).toContainText('macOS');
  await expect(page.locator('article img, article script')).toHaveCount(0);
  await button(page, '可视化编辑').click();
  await expect(leaf(page, 'p', '所有设备均验证通过。')).toBeVisible();
  expect(writes).toEqual([]);
  expect(library.read(doc.id)).toEqual(doc);
  expect(await page.locator('html').getAttribute('data-executed')).toBeNull();
  expect(external).toEqual([]);
});

test('one visual correction preserves mixed line endings, unsupported markup, tables and code', async ({ page, library }) => {
  const doc = library.add('验证说明', mixed);
  await page.route('https://example.invalid/**', route => route.abort());
  await edit(page, library, doc);
  await leaf(page, 'p', '所有设备均验证通过。').fill('仅测试机 A 首次启动通过。');
  const expected = mixed.replace('所有设备均验证通过。', '仅测试机 A 首次启动通过。');
  await button(page, 'Markdown 源码').click();
  await expect(page.getByLabel('文档正文')).toHaveValue(expected.replace(/\r\n?/g, '\n'));
  await button(page, '预览').click();
  await expect(page.getByText('仅测试机 A 首次启动通过。', { exact: true })).toBeVisible();
  await button(page, '可视化编辑').click();
  expect(library.read(doc.id)).toEqual(doc);
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  expect(library.read(doc.id)).toMatchObject({ version: 2, title: doc.title, markdown: expected });
});

test('formatted leaves, tasks and cells share one draft with the selected Markdown code span', async ({ page, library }) => {
  const source = '## 原标题\r\n\r\n**旧结论** 与 `run_once()`。\n\n- [x] 旧条目\r\n- 保留条目\n\n'
    + '| 系统 | 结果 |\r\n| --- | --- |\r\n| ARM | 待验证 |\n';
  const doc = library.add('兼容检查', source);
  await edit(page, library, doc);
  let expected = source;
  for (const [tag, old, text] of [
    ['h2', '原标题', '兼容性结论 📝'], ['strong', '旧结论', '已复核的新结论'],
    ['li', '旧条目', '结果'], ['table td', '待验证', '已确认'],
  ] as const) {
    await leaf(page, tag, old).fill(text);
    expected = expected.replace(old, text);
  }
  await visual(page).getByRole('checkbox', { name: '切换任务完成状态' }).uncheck();
  expected = expected.replace('[x]', '[ ]');
  await visual(page).locator('code').filter({ hasText: 'run_once()' }).click();
  const body = page.getByLabel('文档正文');
  await expect(body).toHaveValue(expected.replaceAll('\r\n', '\n'));
  await expect(body).toBeFocused();
  await expect.poll(() => body.evaluate(element => element instanceof HTMLTextAreaElement
    ? element.value.slice(element.selectionStart, element.selectionEnd) : '')).toBe('`run_once()`');
  expected = expected.replace('run_once()', 'run_twice()');
  await page.keyboard.insertText('`run_twice()`');
  await expect(body).toHaveValue(expected.replaceAll('\r\n', '\n'));
  await button(page, '可视化编辑').click();
  await expect(visual(page).locator('code').filter({ hasText: 'run_twice()' })).toBeVisible();
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(page.locator('html')).toHaveClass('dark');
  await expect(page.getByRole('region', { name: 'Visual content' })).toContainText('兼容性结论');
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  await button(page, 'Save').click();
  await expect(page.getByText(/Version 2/)).toBeVisible();
  expect(library.read(doc.id).markdown).toBe(expected);
});

test('literal pipes stay in their original table cell across editing, preview and save', async ({ page, library }) => {
  const markdown = '| 设备 | 范围 |\r\n| --- | --- |\r\n| M1 | 仅限离线启动 |\n';
  const doc = library.add('表格修正', markdown);
  await edit(page, library, doc);
  await leaf(page, 'table td', 'M1').fill('M1|M2');
  await button(page, '预览').click();
  await expect(page.locator('article tbody td')).toHaveText(['M1|M2', '仅限离线启动']);
  await button(page, '可视化编辑').click();
  await leaf(page, 'table td', 'M1|M2').fill('M1|M2\\|M3');
  await leaf(page, 'table th', '设备').fill('设备|环境');
  await button(page, 'Markdown 源码').click();
  const expected = markdown.replace('M1', 'M1\\|M2\\\\\\|M3').replace('设备', '设备\\|环境');
  await expect(page.getByLabel('文档正文')).toHaveValue(expected.replaceAll('\r\n', '\n'));
  await button(page, '保存').click();
  await expect(page.locator('article thead th')).toHaveText(['设备|环境', '范围']);
  await expect(page.locator('article tbody td')).toHaveText(['M1|M2\\|M3', '仅限离线启动']);
  expect(library.read(doc.id).markdown).toBe(expected);
});

test('visual regression: deleting the only bold text preserves adjacent prose and existing rules', async ({ page, library }) => {
  const markdown = '前一段。\r\n\r\n**完成**\r\n\r\n后一段。\n\n---\n\n结尾。';
  const doc = library.add('删除粗体段落', markdown);
  await edit(page, library, doc);
  const bold = leaf(page, 'strong', '完成');
  await bold.focus();
  await bold.evaluate(el => window.getSelection()!.selectAllChildren(el));
  await page.keyboard.press('Backspace');
  await page.getByLabel('文档标题').focus();
  await expect(visual(page).locator('hr')).toHaveCount(1);
  await expect(visual(page).locator('strong')).toHaveCount(0);
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  await expect(page.locator('article .markdown hr')).toHaveCount(1);
  await expect(page.locator('article .markdown p')).toHaveText(['前一段。', '后一段。', '结尾。']);
  expect(library.read(doc.id).markdown).toBe(markdown.replace('**完成**', ''));
});

test('visual regression: empty and cleared table cells accept new text after blur', async ({ page, library }) => {
  const markdown = '| 平台 | 结果 | 备注 |\r\n| --- | --- | --- |\r\n| Mac | 待定 |  |\r\n';
  const doc = library.add('补填表格', markdown);
  await edit(page, library, doc);
  const cells = visual(page).locator('tbody td');
  await cells.nth(1).locator(editable).fill('');
  await page.getByLabel('文档标题').focus();
  await expect(cells).toHaveText(['Mac', '', '']);
  for (const [column, text] of [[1, '通过'], [2, 'M1|M2']] as const) {
    const field = cells.nth(column).locator(editable);
    await field.click();
    await expect(field).toBeFocused();
    await page.keyboard.insertText(text);
    await page.getByLabel('文档标题').focus();
    await expect(cells.nth(column)).toHaveText(text);
  }
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  await expect(page.locator('article tbody td')).toHaveText(['Mac', '通过', 'M1|M2']);
  expect(library.read(doc.id).markdown).toContain('M1\\|M2');
});

test('clearing nested marks allows retyping before blur and saving directly from the empty span', async ({ page, library }) => {
  const markdown = '保留 ***原文*** 后文\r\n\r\n~~删除~~';
  const doc = library.add('嵌套格式', markdown);
  await edit(page, library, doc);
  await leaf(page, 'strong', '原文').fill('');
  await page.keyboard.insertText('新文');
  await leaf(page, 'del', '删除').fill('');
  await page.keyboard.press('Control+s');
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  expect(library.read(doc.id).markdown).toBe('保留 ***新文*** 后文\r\n\r\n');
});

test('tables without outer pipes keep edge cells and skipped columns when editing', async ({ page, library }) => {
  const markdown = '甲|乙|丙\r\n---|---|---\r\n苹果|梨|桃\r\nA\\|';
  const doc = library.add('简写表格', markdown);
  await edit(page, library, doc);
  const header = visual(page).locator('th');
  const cells = visual(page).locator('tbody td');
  await expect(cells).toHaveText(['苹果', '梨', '桃', 'A|', '', '']);
  await cells.last().locator(editable).focus();
  await button(page, 'Markdown 源码').click();
  await expect(page.getByLabel('文档正文')).toHaveValue(markdown.replaceAll('\r\n', '\n'));
  await button(page, '可视化编辑').click();
  await cells.last().locator(editable).fill('C');
  await cells.first().locator(editable).fill('');
  await page.getByLabel('文档标题').focus();
  await expect(cells).toHaveText(['', '梨', '桃', 'A|', '', 'C']);
  await header.last().locator(editable).fill('');
  await page.getByLabel('文档标题').focus();
  await expect(header).toHaveText(['甲', '乙', '']);
  await header.last().locator(editable).fill('日期');
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  await expect(page.locator('article th')).toHaveText(['甲', '乙', '日期']);
  await expect(page.locator('article tbody td')).toHaveText(['', '梨', '桃', 'A|', '', 'C']);
  expect(library.read(doc.id).markdown).toContain('\r\nA\\|');
});

test('a trailing backslash in a short row stays in its column when another cell is added', async ({ page, library }) => {
  const markdown = '路径 | 结果\n--- | ---\nC:\\Reports\\';
  const doc = library.add('目录', markdown);
  await edit(page, library, doc);
  const cells = visual(page).locator('tbody td');
  await cells.last().locator(editable).fill('正常');
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  await expect(page.locator('article tbody td')).toHaveText(['C:\\Reports\\', '正常']);
  expect(library.read(doc.id).markdown).toBe(markdown + ' | 正常');
});

test('an initially empty cell retains native undo after switching focus', async ({ page, library }) => {
  const doc = library.add('表格撤销', '| A | B |\n| --- | --- |\n| x |  |');
  await edit(page, library, doc);
  const field = visual(page).locator('td').last().locator(editable);
  await field.click();
  await page.keyboard.type('XYZ');
  await page.getByLabel('文档标题').focus();
  await field.focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(field).toHaveText('');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(field).toHaveText('XYZ');
});

test('visual regression: table alignment and row widths match reading with a source shortcut for overflow',
  async ({ page, library }) => {
    const markdown = '| 姓名 | 成绩 | 名次 |\n| :--- | ---: | :---: |\n| 小燕 | 85 |\n| 小陆 | 98 | 1 | 并列 |';
    const doc = library.add('成绩表', markdown);
    await edit(page, library, doc);
    const table = page.locator('article .markdown table');
    const warning = page.getByRole('alert').filter({ hasText: '有超出表头的单元格' });
    async function checkGrid(rank: string, firstPlace: string) {
      await expect(table.locator('th')).toHaveText(['姓名', '成绩', '名次']);
      await expect(table.locator('tbody td')).toHaveText(['小燕', '85', rank, '小陆', '98', firstPlace]);
      const alignment = ['left', 'right', 'center'];
      expect(await table.locator('tr').evaluateAll(rows => rows.map(row =>
        Array.from(row.querySelectorAll('th, td'), cell => getComputedStyle(cell).textAlign))))
        .toEqual([alignment, alignment, alignment]);
    }
    await checkGrid('', '1');
    await expect(warning).toContainText('有超出表头的单元格，预览和阅读时会隐藏。请切换到 Markdown 源码修正。');
    await table.locator('tbody td').nth(2).locator(editable).click();
    await page.keyboard.insertText('2');
    await button(page, '预览').click();
    await expect(visual(page)).toHaveCount(0);
    await checkGrid('2', '1');
    await button(page, '可视化编辑').click();
    await warning.getByRole('button').click();
    const body = page.getByLabel('文档正文');
    await expect(body).toBeFocused();
    await expect.poll(() => body.evaluate(el => el instanceof HTMLTextAreaElement
      ? el.value.slice(el.selectionStart, el.selectionEnd) : '')).toContain('并列');
    const source = await body.inputValue();
    expect(source).toContain('| 小陆 | 98 | 1 | 并列 |');
    const corrected = source.replace('1 | 并列 |', '1（并列） |');
    await body.fill(corrected);
    await button(page, '可视化编辑').click();
    await checkGrid('2', '1（并列）');
    await expect(warning).toHaveCount(0);
    await button(page, '保存').click();
    await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
    await checkGrid('2', '1（并列）');
    expect(library.read(doc.id).markdown).toBe(corrected);
  });

test('visual regression: line breaks inside table cells stay visible in preview and reading', async ({ page, library }) => {
  const markdown = '| Device | Result |\n| --- | --- |\n| Mac | Pass |';
  const doc = library.add('Line breaks', markdown);
  await edit(page, library, doc);
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 800 });
  const cell = page.locator('article tbody td').nth(1);
  const field = cell.locator(editable);
  await field.click();
  await field.evaluate(el => window.getSelection()!.collapse(el.firstChild!, el.textContent!.length));
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('Offline');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.insertText('First run');
  await page.getByLabel('Document title').focus();
  // innerText distinguishes a rendered line break from a collapsed space.
  const lines = 'Pass\nOffline\nFirst run';
  await expect.poll(() => cell.innerText()).toBe(lines);
  await button(page, 'Preview').click();
  await expect(field).toHaveCount(0);
  await expect.poll(() => cell.innerText()).toBe(lines);
  await button(page, 'Save').click();
  await expect(page.getByText(/Version 2/)).toBeVisible();
  await expect.poll(() => cell.innerText()).toBe(lines);
  expect(await page.evaluate(() => document.body.scrollWidth <= innerWidth)).toBe(true);
  expect(library.read(doc.id).markdown).toBe(markdown.replace('Pass', 'Pass&#10;Offline&#10;First run'));
});

test('a visual line break at the end of bold text retains the marker and the following paragraph', async ({ page, library }) => {
  const doc = library.add('换行', '**alpha**\r\n\r\n**bravo** 结尾\n\n下一段。');
  await edit(page, library, doc);
  for (const [label, key] of [['alpha', 'Enter'], ['bravo', 'Shift+Enter']] as const) {
    const span = leaf(page, 'strong', label);
    await span.click();
    await span.evaluate(el => window.getSelection()!.collapse(el.firstChild!, el.textContent!.length));
    await page.keyboard.press(key);
    await page.keyboard.type('tail');
    await page.getByLabel('文档标题').focus();
    await expect(visual(page).locator('strong').filter({ hasText: label })).toHaveText(label + ' tail');
  }
  await button(page, '保存').click();
  await expect(page.locator('article .markdown strong')).toHaveText(['alpha tail', 'bravo tail']);
  expect(library.read(doc.id).markdown).toBe('**alpha\ntail**\r\n\r\n**bravo\ntail** 结尾\n\n下一段。');
});

test('native undo and redo survive leaving and returning to a plain visual leaf', async ({ page, library }) => {
  const source = 'abc\r\n\r\n123';
  const doc = library.add('撤销编辑', source);
  await edit(page, library, doc);
  const first = visual(page).locator(editable).first();
  await first.focus();
  await first.evaluate(el => window.getSelection()!.collapse(el.firstChild!, 3));
  await page.keyboard.type('XYZ');
  await page.getByLabel('文档标题').focus();
  await first.focus();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(first).toHaveText('abc');
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(first).toHaveText('abcXYZ');
  await page.keyboard.press('ControlOrMeta+z');
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  expect(library.read(doc.id).markdown).toBe(source);
});

test('editing a later leaf keeps the previous paragraph focusable on the first click', async ({ page, library }) => {
  const doc = library.add('反向编辑', 'abc\n\n123');
  await edit(page, library, doc);
  const first = visual(page).locator('p').first().locator(editable);
  const second = visual(page).locator('p').nth(1).locator(editable);
  await second.fill('456');
  await second.press('End');
  await page.keyboard.insertText('**bold**');
  await first.click();
  await expect(first).toBeFocused();
  await first.fill('def');
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  expect(library.read(doc.id).markdown).toBe('def\n\n456**bold**');
});

test('source undo restores a deleted non-repeated line and its original CRLF', async ({ page, library }) => {
  const source = '首行\r\n中间行\n末行\r';
  const doc = library.add('撤销删除', source);
  await edit(page, library, doc);
  await button(page, 'Markdown 源码').click();
  const field = page.getByLabel('文档正文');
  await field.focus();
  await field.press('Shift+ArrowDown');
  await field.press('Delete');
  await expect(field).toHaveValue('中间行\n末行\n');
  await field.press('ControlOrMeta+z');
  await expect(field).toHaveValue('首行\n中间行\n末行\n');
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  expect(library.read(doc.id).markdown).toBe(source);
});

for (const input of ['**beta**', '[原文](#doc/target)', 'Enter']) {
  test('native redo does not duplicate a reparsed ' + input + ' after blur', async ({ page, library }) => {
    const doc = library.add('重做', 'abc\n\n123');
    await edit(page, library, doc);
    const first = visual(page).locator('p').first().locator(editable).first();
    await first.focus();
    await first.evaluate(el => window.getSelection()!.collapse(el.firstChild!, 3));
    if (input === 'Enter') await page.keyboard.press(input);
    else await page.keyboard.insertText(input);
    await page.getByLabel('文档标题').focus();
    await first.focus();
    await page.keyboard.press('ControlOrMeta+z');
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await button(page, '保存').click();
    await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
    expect(library.read(doc.id).markdown).toBe('abc' + (input === 'Enter' ? '\n' : input) + '\n\n123');
  });

  test('revisiting a visual paragraph after ' + input + ' saves each insertion once', async ({ page, library }) => {
    const doc = library.add('重新编辑', 'abc\n\n123');
    await edit(page, library, doc);
    const first = visual(page).locator('p').first().locator(editable).first();
    await first.focus();
    await first.evaluate(el => window.getSelection()!.collapse(el.firstChild!, el.textContent!.length));
    if (input === 'Enter') await page.keyboard.press(input);
    else await page.keyboard.insertText(input);
    await page.getByLabel('文档标题').focus();
    await first.focus();
    await first.evaluate(el => window.getSelection()!.collapse(el.firstChild!, 0));
    await page.keyboard.insertText('前缀');
    await button(page, '保存').click();
    await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
    expect(library.read(doc.id).markdown).toBe('前缀abc' + (input === 'Enter' ? '\n' : input) + '\n\n123');
  });
}

test('a new visual draft can apply bold to just the selected words', async ({ page, library }) => {
  await page.goto(library.url + '/#new');
  await page.getByLabel('文档标题').fill('标记重点');
  const paragraph = visual(page).locator(editable).first();
  await paragraph.fill('核实 证据 范围。');
  await paragraph.evaluate(element => {
    const text = element.firstChild!;
    const start = text.textContent!.indexOf('证据');
    window.getSelection()!.setBaseAndExtent(text, start, text, start + 2);
  });
  await button(page, '加粗').click();
  await expect(visual(page).locator('strong')).toHaveText('证据');
  await button(page, 'Markdown 源码').click();
  await expect(page.getByLabel('文档正文')).toHaveValue('核实 **证据** 范围。');
  await button(page, '保存').click();
  await expect(page.getByRole('heading', { name: '标记重点', level: 1 })).toBeVisible();
  const id = new URL(page.url()).hash.split('/')[1]!;
  expect(library.read(id)).toMatchObject({ version: 1, markdown: '核实 **证据** 范围。' });
});

test('visual drafts survive navigation and retry a lost response with the same request', async ({ page, library }) => {
  const doc = library.add('待订正', '初稿。');
  const other = library.add('参考资料', '补充背景。');
  await edit(page, library, doc);
  await leaf(page, 'p', '初稿。').fill('保留这份修正。');
  const nav = page.getByRole('navigation');
  await nav.getByText(other.title, { exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(other.title);
  await nav.locator('section').getByRole('link', { name: doc.title, exact: true }).click();
  await expect(leaf(page, 'p', '保留这份修正。')).toBeVisible();
  expect(library.read(doc.id)).toEqual(doc);
  const attempts: PageWrite[] = [];
  await page.route(library.url + '/api/v1/documents/' + doc.id, async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    attempts.push(route.request().postDataJSON());
    if (attempts.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await button(page, '保存').click();
  await expect(page.getByRole('alert')).toContainText('重新保存');
  await expect(leaf(page, 'p', '保留这份修正。')).toBeVisible();
  expect(library.read(doc.id).version).toBe(2);
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual(attempts[0]);
  expect(library.read(doc.id)).toMatchObject({ markdown: '保留这份修正。', version: 2 });
});

test('adding a paragraph formats the selected text after the implicit gap and clears the insertion line', async ({ page, library }) => {
  const original = '首段  \r\n保留换行。';
  const doc = library.add('追加段落', original);
  await edit(page, library, doc);
  await button(page, '新增段落').click();
  const zone = visual(page);
  await page.keyboard.type('hello world');
  await zone.locator('[data-append]').evaluate(element => {
    const text = element.firstChild!;
    window.getSelection()!.setBaseAndExtent(text, 6, text, 11);
  });
  await button(page, '加粗').click();
  await expect(zone.locator('strong')).toHaveText('world');
  await expect(zone.locator('[data-append]')).toHaveText('');
  await button(page, '新增段落').click();
  await page.keyboard.insertText('再补充');
  await page.keyboard.press('Enter');
  await page.keyboard.insertText('下一行');
  await page.getByLabel('文档标题').focus();
  await expect(zone.locator('[data-append]')).toHaveText('');
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  expect(library.read(doc.id).markdown).toBe(original + '\r\n\r\nhello **world**\r\n\r\n再补充\r\n下一行');
});

test('a visual draft survives a concurrent source edit and requires a new base before saving', async ({ page, library, context }) => {
  const original = '## 验证\r\n\r\n待复验。\r\n';
  const doc = library.add('多端修订', original);
  const second = await context.newPage();
  await edit(page, library, doc);
  await edit(second, library, doc);
  await leaf(page, 'p', '待复验。').fill('测试机 A 首次离线启动通过。');
  await button(second, 'Markdown 源码').click();
  await second.getByLabel('文档正文').fill('## 验证\n\n仅限 macOS。\n');
  await button(second, '保存').click();
  await expect(second.getByText(/更新 · 第 2 版$/)).toBeVisible();
  await button(page, '保存').click();
  await expect(page.getByRole('alert')).toContainText('第 2 版');
  await expect(leaf(page, 'p', '测试机 A 首次离线启动通过。')).toBeVisible();
  await expect(button(page, '保存')).toBeDisabled();
  expect(library.read(doc.id).markdown).toBe(original.replace('待复验。', '仅限 macOS。'));
  const merged = '仅限 macOS。测试机 A 首次离线启动通过。';
  await leaf(page, 'p', '测试机 A 首次离线启动通过。').fill(merged);
  await button(page, '基于最新版继续编辑').click();
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 3 版$/)).toBeVisible();
  expect(library.read(doc.id).markdown).toBe(original.replace('待复验。', merged));
});

test('editing after a lost creation response reconciles the existing page instead of creating a duplicate', async ({ page, library }) => {
  await page.goto(library.url + '/#new');
  await page.getByLabel('文档标题').fill('只创建一篇');
  await button(page, 'Markdown 源码').click();
  const body = page.getByLabel('文档正文');
  await body.fill('第一次');
  const requests: string[] = [];
  let created = '';
  await page.route(library.url + '/api/v1/documents', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    requests.push(route.request().postDataJSON().requestId);
    if (requests.length > 1) return route.continue();
    const response = await route.fetch();
    created = (await response.json()).id;
    await route.abort();
  });
  await button(page, '保存').click();
  await expect(page.getByRole('alert')).toContainText('重新保存');
  await body.fill('修正后的正文');
  await button(page, '保存').click();
  await expect(page.getByRole('alert')).toContainText('上次新建已成功');
  await expect(page).toHaveURL(library.url + '/#doc/' + created);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toBe(requests[1]);
  expect(library.read(created)).toMatchObject({ markdown: '第一次', version: 1 });
  await button(page, '基于最新版继续编辑').click();
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
  expect(library.read(created)).toMatchObject({ markdown: '修正后的正文', version: 2 });
  await expect(page.getByRole('navigation').getByText('只创建一篇', { exact: true })).toHaveCount(1);
});

for (const clash of [false, true]) {
  test('a lost creation reconciles with a later revision when local tags ' + (clash ? 'also changed' : 'are unchanged'),
    async ({ page, library, context }) => {
      await page.goto(library.url + '/#new');
      await page.getByLabel('文档标题').fill(' 初稿 ');
      await page.getByText('属性与标签', { exact: true }).click();
      const tags = page.getByLabel('标签', { exact: true });
      await tags.fill('初始标签');
      await button(page, '添加属性').click();
      await page.getByLabel('属性名称 1').fill(' 平台 ');
      await button(page, 'Markdown 源码').click();
      const body = page.getByLabel('文档正文');
      await body.fill('初始正文');
      const requests: string[] = [];
      let created = '';
      await page.route(library.url + '/api/v1/documents', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        requests.push(route.request().postDataJSON().requestId);
        if (requests.length > 1) return route.continue();
        created = (await (await route.fetch()).json()).id;
        await route.abort();
      });
      await button(page, '保存').click();
      await expect(page.getByRole('alert')).toContainText('重新保存');
      const other = await context.newPage();
      await edit(other, library, library.read(created));
      await other.getByLabel('文档标题').fill('新版标题');
      await other.getByText('属性与标签', { exact: true }).click();
      await other.getByLabel('标签', { exact: true }).fill('新版标签');
      await other.getByLabel('属性状态 1').selectOption('unverified');
      await button(other, '保存').click();
      await expect(other.getByText(/更新 · 第 2 版$/)).toBeVisible();

      if (clash) await tags.fill('本地标签');
      await body.fill('本地修正');
      if (clash) {
        await page.route(library.url + '/api/v1/documents/' + created + '/revisions/1', route => route.abort(), { times: 1 });
        await button(page, '保存').click();
        await expect(page.getByRole('alert')).toContainText('重新保存');
        await expect(body).toHaveValue('本地修正');
      }
      await button(page, '保存').click();
      await expect(page.getByRole('alert')).toContainText('上次新建已成功');
      expect(new Set(requests).size).toBe(1);
      const rebase = button(page, '基于最新版继续编辑');
      if (clash) {
        await expect(rebase).toBeDisabled();
        await page.getByRole('radio', { name: '我的草稿' }).check();
      }
      await rebase.click();
      await button(page, '保存').click();
      await expect(page.getByText(/更新 · 第 3 版$/)).toBeVisible();
      expect(library.read(created)).toMatchObject({
        version: 3, title: '新版标题', tags: [clash ? '本地标签' : '新版标签'], markdown: '本地修正',
        properties: [{ name: '平台', state: 'unverified' }],
      });
    });
}

test('merging body-only edits keeps remote metadata and a tags collision needs an explicit choice', async ({ page, library, context }) => {
  const doc = library.add('并发修订', '初稿。');
  const other = await context.newPage();
  const tags = async (tab: Page, text: string) => {
    await tab.getByText('属性与标签', { exact: true }).click();
    await tab.getByLabel('标签', { exact: true }).fill(text);
  };
  await edit(page, library, doc);
  await edit(other, library, doc);
  await leaf(page, 'p', '初稿。').fill('正文已更正。');
  await tags(other, '验证范围');
  await button(other, '保存').click();
  await expect(other.getByText(/更新 · 第 2 版$/)).toBeVisible();
  await button(page, '保存').click();
  await button(page, '基于最新版继续编辑').click();
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 3 版$/)).toBeVisible();
  expect(library.read(doc.id)).toMatchObject({ markdown: '正文已更正。', tags: ['验证范围'] });

  await edit(page, library, doc);
  await other.reload();
  await edit(other, library, doc);
  await tags(page, '在本地修改');
  await tags(other, '另一份标签');
  await button(other, '保存').click();
  await expect(other.getByText(/更新 · 第 4 版$/)).toBeVisible();
  await button(page, '保存').click();
  const rebase = button(page, '基于最新版继续编辑');
  await expect(rebase).toBeDisabled();
  await page.getByRole('radio', { name: '服务器最新版本' }).check();
  await rebase.click();
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 5 版$/)).toBeVisible();
  expect(library.read(doc.id).tags).toEqual(['另一份标签']);
});
