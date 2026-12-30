import { expect, type Page } from '@playwright/test';
import { button, edit, editable, leaf, test, visual } from '../helpers/visual.js';

async function selectLeaf(page: Page, tag: string, text: string) {
  await leaf(page, tag, text).click();
  await page.keyboard.press('ControlOrMeta+a');
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(text);
}

async function save(page: Page) {
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
}

for (const [tag, column, text] of [
  ['th', 0, ' '], ['th', 2, '  '], ['td', 0, ' '], ['td', 2, '  '], ['td', 1, ' '], ['td', 0, '\u3000'],
] as const) {
  test('whitespace replacement keeps the grid in ' + tag + ' column ' + column + ' (' + text.charCodeAt(0) + ')',
    async ({ page, library }) => {
      const doc = library.add('简写表格', 'A|B|C\r\n---|---|---\r\n甲|乙|丙\n\n后文');
      await edit(page, library, doc);
      const headers = ['A', 'B', 'C'];
      const values = ['甲', '乙', '丙'];
      const data = tag === 'th' ? headers : values;
      await selectLeaf(page, tag, data[column]!);
      await page.keyboard.insertText(text);
      await page.getByLabel('文档标题').focus();
      data[column] = '';
      const table = page.locator('article .markdown');
      await expect(table.locator('th')).toHaveText(headers);
      await expect(table.locator('tbody td')).toHaveText(values);
      await button(page, '预览').click();
      await expect(table.locator('th')).toHaveText(headers);
      await expect(table.locator('tbody td')).toHaveText(values);
      await save(page);
      await expect(table.locator('th')).toHaveText(headers);
      await expect(table.locator('tbody td')).toHaveText(values);
      const markdown = library.read(doc.id).markdown;
      expect(markdown).toContain('\r\n---|---|---\r\n');
      expect(markdown.endsWith('\n\n后文')).toBe(true);
      if (text === '\u3000') expect(markdown).toContain('\u3000|乙|丙');
    });
}

test('undo and redo of a blank compact edge preserve the original cell, pipes and neighbouring values', async ({ page, library }) => {
  const source = 'A|B|C\n---|---|---\n甲|乙|丙';
  const doc = library.add('撤销首列', source);
  await edit(page, library, doc);
  const cells = visual(page).locator('td');
  const field = cells.first().locator(editable);
  await selectLeaf(page, 'td', '甲');
  await page.keyboard.type(' ');
  await page.getByLabel('文档标题').focus();
  await expect(cells).toHaveText(['', '乙', '丙']);
  await field.click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(cells).toHaveText(['甲', '乙', '丙']);
  await page.keyboard.press('ControlOrMeta+Shift+z');
  await expect(cells).toHaveText(['', '乙', '丙']);
  await page.keyboard.press('ControlOrMeta+z');
  await save(page);
  expect(library.read(doc.id).markdown).toBe(source);
});

test('a blank formatted edge stays editable and keeps the other columns in place', async ({ page, library }) => {
  const doc = library.add('首列补写', 'A|B\n---|---\n**甲**|乙');
  await edit(page, library, doc);
  await selectLeaf(page, 'strong', '甲');
  await page.keyboard.press('Space');
  await page.getByLabel('文档标题').focus();
  const row = visual(page).locator('tbody td');
  await expect(row).toHaveText(['', '乙']);
  await row.first().locator(editable).fill('丙');
  await save(page);
  await expect(page.locator('article tbody td')).toHaveText(['丙', '乙']);
  await expect(page.locator('article td strong')).toHaveText('丙');
});

for (const offset of [0, 1]) {
  test('restored table text with the caret at offset ' + offset + ' in a fresh final LF node', async ({ page, library }) => {
    const doc = library.add('行尾重做', 'A|B\n---|---\n甲|乙');
    await edit(page, library, doc);
    const field = leaf(page, 'td', '乙');
    await field.focus();
    // Reproduce the node replacement seen in WebKit. Other engines can keep
    // the same nodes on native redo, which masks the distinction in this test.
    await field.evaluate((el, at) => {
      const last = document.createTextNode('\n');
      el.replaceChildren('ABC', document.createTextNode('\n'), last);
      window.getSelection()!.collapse(last, at);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'historyRedo' }));
    }, offset);
    await save(page);
    expect(library.read(doc.id).markdown).toBe('A|B\n---|---\n甲|ABC' + '&#10;'.repeat(offset + 1));
  });
}

for (const key of ['Backspace', 'Delete']) {
  test('a held ' + key + ' after deleting one character cannot spill out of the visual span', async ({ page, library }) => {
    const doc = library.add('逐字删除', '`甲`~~旧稿~~`乙`');
    await edit(page, library, doc);
    await selectLeaf(page, 'del', '旧稿');
    await page.keyboard.press(key === 'Backspace' ? 'ArrowRight' : 'ArrowLeft');
    const remaining = key === 'Backspace' ? '旧' : '稿';
    const body = page.getByLabel('文档正文');
    await page.keyboard.down(key);
    try {
      await expect(visual(page).locator('del')).toHaveText(remaining);
      await page.keyboard.down(key);
      await expect(body).toBeFocused();
      for (let i = 0; i < 3; i++) await page.keyboard.down(key);
      await expect(body).toHaveValue('`甲`~~' + remaining + '~~`乙`');
    } finally {
      await page.keyboard.up(key);
    }
    await page.keyboard.insertText(' ');
    await save(page);
    expect(library.read(doc.id).markdown).toBe('`甲` `乙`');
  });

  test('holding ' + key + ' through the switch to Markdown preserves the selected text and both code spans',
    async ({ page, library }) => {
      const source = '前文\r\n\r\n`甲`~~旧~~`乙`\n\n后文';
      const doc = library.add('长按删除', source);
      await edit(page, library, doc);
      await selectLeaf(page, 'del', '旧');
      const body = page.getByLabel('文档正文');
      const warning = page.getByText(/直接删除会改变相邻内容/);
      const selected = () => body.evaluate(el => el instanceof HTMLTextAreaElement
        && el.value.slice(el.selectionStart, el.selectionEnd));
      await page.keyboard.down(key);
      try {
        await expect(body).toBeFocused();
        await expect(warning).toBeVisible();
        await expect.poll(selected).toBe('~~旧~~');
        // A held key sends repeat events to the newly focused textarea before keyup.
        await page.keyboard.down(key);
        await page.keyboard.down(key);
        await expect(body).toHaveValue(source.replaceAll('\r\n', '\n'));
        expect(await selected()).toBe('~~旧~~');
        await expect(warning).toBeVisible();
      } finally {
        await page.keyboard.up(key);
      }
      // Releasing the key must not leave ordinary source edits blocked.
      await page.keyboard.press(key);
      await expect(body).toHaveValue(source.replaceAll('\r\n', '\n').replace('~~旧~~', ''));
      await page.keyboard.press('Space');
      await expect(warning).toHaveCount(0);
      await save(page);
      await expect(page.locator('article .markdown code')).toHaveText(['甲', '乙']);
      expect(library.read(doc.id).markdown).toBe(source.replace('~~旧~~', ' '));
    });
}

const links = [
  ['direct toolbar selection', '警告!', '警告!', 'toolbar'],
  ['typed brackets', '警告!', '警告!', 'brackets'],
  ['toolbar after clearing', '警告!', '警告!', 'clear'],
  ['table cell', '警告!', '警告!', 'table'],
  ['full-width punctuation', '警告！', '警告！', 'toolbar'],
  ['already escaped punctuation', '警告\\!', '警告!', 'toolbar'],
  ['literal backslash before punctuation', '警告\\\\!', '警告\\!', 'toolbar'],
  ['following prose', '警告!', '警告!', 'prose'],
] as const;

for (const [scenario, prefix, visible, method] of links) {
  test('a bold link after an exclamation mark stays a link with ' + scenario, async ({ page, library }) => {
    const target = library.add('引用目标', '依据');
    const suffix = method === 'prose' ? '后文' : '';
    const text = prefix + '**提示**' + suffix;
    const table = method === 'table';
    const doc = library.add('插入链接', table ? '| 说明 | 状态 |\n| --- | --- |\n| ' + text + ' | 保留 |' : text);
    await edit(page, library, doc);
    await selectLeaf(page, 'strong', '提示');
    if (method === 'clear') await page.keyboard.press('Backspace');
    if (method === 'brackets') await page.keyboard.type('[[');
    else await button(page, '插入文档链接').click();
    const picker = page.getByRole('dialog', { name: '插入文档链接' });
    await picker.getByRole('button', { name: /引用目标/ }).click();
    await picker.getByRole('button', { name: '插入链接', exact: true }).click();
    await expect(picker).toHaveCount(0);
    await expect(page.getByRole('alert')).toHaveCount(0);
    await save(page);
    const article = page.locator('article .markdown');
    const content = article.locator(table ? 'tbody td' : 'p');
    const expected = visible + target.title + suffix;
    await expect(content).toHaveText(table ? [expected, '保留'] : [expected]);
    await expect(content.getByRole('link', { name: target.title })).toHaveAttribute('href', '#doc/' + target.id);
    // Markdown may put the marks around the link or inside its label.
    await expect(content.locator('strong a, a strong')).toHaveText(target.title);
    await expect(article.locator('img')).toHaveCount(0);
  });
}
