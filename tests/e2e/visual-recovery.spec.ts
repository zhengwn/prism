import { expect, type Locator, type Page } from '@playwright/test';
import { button, edit, editable, leaf, test, visual } from '../helpers/visual.js';

async function erase(page: Page, field: Locator) {
  await field.click();
  await field.evaluate(el => window.getSelection()!.selectAllChildren(el));
  await page.keyboard.press('Backspace');
}

async function save(page: Page) {
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
}

for (const count of [2, 3]) {
  test('the first click after clearing bold text edits the next of ' + count + ' paragraphs', async ({ page, library }) => {
    const tail = count === 3 ? '\n\n最后一段。' : '';
    const doc = library.add('连续编辑', '**原文**\r\n\r\n下一段' + tail);
    await edit(page, library, doc);
    await erase(page, leaf(page, 'strong', '原文'));
    const next = leaf(page, 'p', '下一段');
    await next.click();
    await expect(next).toBeFocused();
    // Using locator.press or fill here would refocus the target and hide a lost click.
    await page.keyboard.insertText('已补充');
    await save(page);
    const markdown = library.read(doc.id).markdown;
    expect(markdown.split('\r\n\r\n')[1]?.split('\n')[0]).toContain('已补充');
    expect(markdown.replace('已补充', '')).toBe('\r\n\r\n下一段' + tail);
  });
}

test('cleared headings and checked tasks stay editable after blur', async ({ page, library }) => {
  const doc = library.add('补全条目', '## **计划**\r\n\r\n- [x] **完成**\n- [ ] 复核');
  await edit(page, library, doc);
  const body = visual(page);
  const tasks = body.getByRole('checkbox');
  for (const [tag, before, after] of [['h2', '计划', '新计划'], ['li', '完成', '已交付']] as const) {
    await erase(page, leaf(page, tag, before));
    await page.getByLabel('文档标题').focus();
    await expect(tasks).toHaveCount(2);
    await expect(tasks.first()).toBeChecked();
    await expect(tasks.last()).not.toBeChecked();
    const field = body.locator(tag).first().locator(editable);
    await expect(field).toHaveText('');
    await field.click();
    await expect(field).toBeFocused();
    await page.keyboard.insertText(after);
    await expect(field).toHaveText(after);
  }
  await save(page);
  const article = page.locator('article .markdown');
  await expect(article.locator('h2')).toHaveText('新计划');
  await expect(article.locator('li')).toHaveText(['已交付', '复核']);
  await expect(article.getByRole('checkbox').first()).toBeChecked();
  await expect(article.getByRole('checkbox').last()).not.toBeChecked();
  expect(library.read(doc.id).markdown).toContain('- [x] ');
});

test('empty tasks and headings survive saving, reopening and refilling', async ({ page, library }) => {
  const doc = library.add('重新打开', '## **计划** ##\n\n- [x] **完成**');
  await edit(page, library, doc);
  await erase(page, leaf(page, 'h2', '计划'));
  await erase(page, leaf(page, 'li', '完成'));
  await save(page);
  const article = page.locator('article .markdown');
  await expect(article.getByRole('checkbox')).toBeChecked();
  await button(page, '编辑').click();
  const body = visual(page);
  await body.locator('h2').locator(editable).fill('安排');
  await body.getByRole('checkbox').uncheck();
  await body.locator('li').locator(editable).fill('待确认');
  await button(page, '保存').click();
  await expect(article.locator('h2')).toHaveText('安排');
  await expect(article.getByRole('checkbox')).not.toBeChecked();
  expect(library.read(doc.id).markdown).toBe('## 安排 ##\n\n- [ ] 待确认');
});

test('undo before blur preserves a pre-existing empty column', async ({ page, library }) => {
  const source = '| A | B | C |\n| --- | --- | --- |\n| 甲 | |';
  const doc = library.add('撤销补列', source);
  await edit(page, library, doc);
  await visual(page).locator('tbody td').last().locator(editable).click();
  await page.keyboard.type('XYZ');
  await page.keyboard.press('ControlOrMeta+z');
  await save(page);
  expect(library.read(doc.id).markdown).toBe(source);
});

for (const row of ['| 甲 |', '甲|乙']) {
  test('undo after blur restores the exact short row ' + row + ' after adding a missing column', async ({ page, library }) => {
    const source = '| A | B | C |\r\n| --- | --- | --- |\r\n' + row + '\n\n后文';
    const second = row.includes('乙') ? '乙' : '';
    const doc = library.add('短行撤销', source);
    await edit(page, library, doc);
    const cells = visual(page).locator('tbody td');
    const field = cells.last().locator(editable);
    await expect(cells).toHaveText(['甲', second, '']);
    await field.click();
    await page.keyboard.type('XYZ');
    await page.getByLabel('文档标题').focus();
    await expect(cells).toHaveText(['甲', second, 'XYZ']);
    await field.click();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(cells).toHaveText(['甲', second, '']);
    await page.keyboard.press('ControlOrMeta+Shift+z');
    await expect(cells).toHaveText(['甲', second, 'XYZ']);
    await page.keyboard.press('ControlOrMeta+z');
    await expect(cells).toHaveText(['甲', second, '']);
    await save(page);
    expect(library.read(doc.id).markdown).toBe(source);
  });
}

test('undoing the middle cell keeps a previously filled third cell in place', async ({ page, library }) => {
  const doc = library.add('逐格撤销', '| A | B | C |\n| --- | --- | --- |\n| 甲 |');
  await edit(page, library, doc);
  const cells = visual(page).locator('tbody td');
  await cells.last().locator(editable).click();
  await page.keyboard.type('XYZ');
  await page.getByLabel('文档标题').focus();
  const middle = cells.nth(1).locator(editable);
  await middle.click();
  await page.keyboard.type('ABC');
  await page.getByLabel('文档标题').focus();
  await expect(cells).toHaveText(['甲', 'ABC', 'XYZ']);
  await middle.click();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(cells).toHaveText(['甲', '', 'XYZ']);
  await save(page);
  await expect(page.locator('article tbody td')).toHaveText(['甲', '', 'XYZ']);
});

for (const method of ['toolbar', 'typed brackets']) {
  test('inserting a link via ' + method + ' in a cleared bold span keeps it bold', async ({ page, library }) => {
    const target = library.add('引用目标', '依据');
    const doc = library.add('替换为链接', '前**待替换**后');
    await edit(page, library, doc);
    await erase(page, leaf(page, 'strong', '待替换'));
    if (method === 'toolbar') await button(page, '插入文档链接').click();
    else await page.keyboard.type('[[');
    const picker = page.getByRole('dialog', { name: '插入文档链接' });
    await picker.getByRole('button', { name: /引用目标/ }).click();
    await picker.getByRole('button', { name: '插入链接', exact: true }).click();
    await expect(visual(page).locator('strong')).toHaveText('引用目标');
    await save(page);
    const href = '#doc/' + target.id;
    await expect(page.locator('article .markdown a')).toHaveAttribute('href', href);
    await expect(page.locator('article .markdown a strong')).toHaveText('引用目标');
    expect(library.read(doc.id).markdown).toBe('前[**引用目标**](' + href + ')后');
  });
}

test('removing a struck span between bold spans joins the visible words without literal stars', async ({ page, library }) => {
  const doc = library.add('合并粗体', '**甲**~~乙~~**丙**');
  await edit(page, library, doc);
  await erase(page, leaf(page, 'del', '乙'));
  await page.getByLabel('文档标题').focus();
  await expect(visual(page).locator('p').first()).toHaveText('甲丙');
  await save(page);
  const paragraph = page.locator('article .markdown p');
  await expect(paragraph).toHaveText('甲丙');
  expect((await paragraph.locator('strong').allTextContents()).join('')).toBe('甲丙');
});

test('a link in a new paragraph does not absorb the preceding bold text', async ({ page, library }) => {
  const target = library.add('参考资料', '依据');
  const doc = library.add('追加链接', '**结论**');
  await edit(page, library, doc);
  await button(page, '新增段落').click();
  await page.keyboard.type('[[');
  const picker = page.getByRole('dialog', { name: '插入文档链接' });
  await picker.getByRole('button', { name: /参考资料/ }).click();
  await picker.getByRole('button', { name: '插入链接', exact: true }).click();
  await save(page);
  expect(library.read(doc.id).markdown).toBe('**结论**\n\n[参考资料](#doc/' + target.id + ')');
});

test('a toolbar link replaces the empty text without shifting compact table cells', async ({ page, library }) => {
  const target = library.add('参考资料', '依据');
  const doc = library.add('替换单元格', 'A|B\n---|---\n原文|乙');
  await edit(page, library, doc);
  await erase(page, leaf(page, 'td', '原文'));
  await button(page, '插入文档链接').click();
  const picker = page.getByRole('dialog', { name: '插入文档链接' });
  await picker.getByRole('button', { name: /参考资料/ }).click();
  await picker.getByRole('button', { name: '插入链接', exact: true }).click();
  await save(page);
  await expect(page.locator('article tbody td')).toHaveText(['参考资料', '乙']);
  expect(library.read(doc.id).markdown).toBe('A|B\n---|---\n[参考资料](#doc/' + target.id + ')|乙');
});

for (const underline of ['---', '===']) {
  test('clearing a Setext heading removes its ' + underline + ' underline without adding a rule', async ({ page, library }) => {
    const doc = library.add('清空标题', '**标题**\r\n' + underline + '\r\n\r\n正文');
    await edit(page, library, doc);
    await erase(page, leaf(page, 'strong', '标题'));
    await page.getByLabel('文档标题').focus();
    await expect(visual(page).locator('hr')).toHaveCount(0);
    await button(page, '预览').click();
    const article = page.locator('article .markdown');
    await expect(article).toHaveText('正文');
    await expect(article.locator('hr')).toHaveCount(0);
    await save(page);
    await expect(article).toHaveText('正文');
    await expect(article.locator('hr')).toHaveCount(0);
    expect(library.read(doc.id).markdown).not.toContain(underline);
  });
}
