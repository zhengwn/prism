import { expect, type Page } from '@playwright/test';
import { button, edit, editable, leaf, test, visual } from '../helpers/visual.js';

async function save(page: Page) {
  await button(page, '保存').click();
  await expect(button(page, '编辑')).toBeVisible();
}

for (const [marker, tag, left, right, space] of [
  ['**', 'strong', '前', '后', ' '],
  ['*', 'em', '前', '后', ' '],
  ['~~', 'del', 'pre', 'suffix', '\t'],
] as const) {
  test('a blank ' + tag + ' between words leaves both sides editable after saving', async ({ page, library }) => {
    const source = 'A|B\r\n---|---\r\n|' + left + marker + '提示' + marker + right + '|乙|\n\n后文';
    const doc = library.add('混排留白', source);
    await edit(page, library, doc);
    await leaf(page, 'td ' + tag, '提示').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText(space);
    await page.getByLabel('文档标题').focus();
    const cells = visual(page).locator('tbody td');
    expect(await cells.allTextContents()).toEqual([left + space + right, '乙']);
    await save(page);
    await button(page, '编辑').click();
    const field = cells.first().locator(editable);
    await field.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.insertText('甲');
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.insertText('丙');
    await save(page);
    expect(library.read(doc.id).markdown).toBe('A|B\r\n---|---\r\n|甲' + left + space + right + '丙|乙|\n\n后文');
  });
}

test('continuing after a space before blur keeps formatting on the replacement alone', async ({ page, library }) => {
  const doc = library.add('同一段补写', 'A|B\n---|---\n前**提示**后|乙');
  await edit(page, library, doc);
  await leaf(page, 'td strong', '提示').click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Space');
  await page.keyboard.insertText('新|值 ');
  await save(page);
  await expect(page.locator('article tbody td')).toHaveText(['前 新|值 后', '乙']);
  await expect(page.locator('article td strong')).toHaveText('新|值');
  await button(page, '编辑').click();
  await leaf(page, 'td strong', '新|值').fill('更新');
  await save(page);
  expect(library.read(doc.id).markdown).toBe('A|B\n---|---\n前 **更新** 后|乙');
});

test('blank marks at either end of a word keep their spaces after reopening', async ({ page, library }) => {
  const doc = library.add('单侧混排', 'A|B\n---|---\n**首**甲|乙**尾**');
  await edit(page, library, doc);
  await leaf(page, 'td strong', '首').fill('    ');
  await page.getByLabel('文档标题').focus();
  await leaf(page, 'td strong', '尾').fill(' ');
  await save(page);
  await button(page, '编辑').click();
  expect(await visual(page).locator('tbody td').locator(editable).allTextContents()).toEqual(['    甲', '乙 ']);
});

test('a blank mark surrounded by punctuation remains formatted and refillable', async ({ page, library }) => {
  const doc = library.add('保留格式', 'A|B\n---|---\n前，**提示**。|乙');
  await edit(page, library, doc);
  await leaf(page, 'td strong', '提示').fill(' ');
  await save(page);
  await button(page, '编辑').click();
  await visual(page).locator('td strong').locator(editable).fill('改写');
  await save(page);
  expect(library.read(doc.id).markdown).toBe('A|B\n---|---\n前，**改写**。|乙');
});

for (const [tag, spaces, reopen] of [
  ['td', '    ', true], ['td', '\t', true], ['th', '    ', false], ['td', '\t', false],
] as const) {
  test('indented ' + tag + ' with ' + spaces.length + ' leading characters ' + (reopen ? 'after reopening' : 'on paste'),
    async ({ page, library }) => {
      const doc = library.add('简写表格缩进', 'A|B|C\r\n---|---|---\r\n甲|乙|丙\n丁|戊|己');
      await edit(page, library, doc);
      const field = visual(page).locator(tag).first().locator(editable);
      await field.click();
      await page.keyboard.press('ControlOrMeta+a');
      if (reopen) {
        await page.keyboard.insertText(spaces);
        await save(page);
        await page.reload();
        await button(page, '编辑').click();
        expect(await field.textContent()).toBe(spaces);
        await field.click();
        await page.keyboard.press('ControlOrMeta+a');
        await page.keyboard.press('ArrowRight');
      }
      await page.keyboard.insertText((reopen ? '' : spaces) + '新值');
      await save(page);
      const table = page.locator('article .markdown table');
      await expect(table.locator('th')).toHaveText([tag === 'th' ? '新值' : 'A', 'B', 'C']);
      await expect(table.locator('td')).toHaveText([tag === 'td' ? '新值' : '甲', '乙', '丙', '丁', '戊', '己']);
      await button(page, '编辑').click();
      expect(await field.textContent()).toBe(spaces + '新值');
      await field.fill('复写');
      await save(page);
      expect(library.read(doc.id).markdown).toBe((tag === 'th' ? '复写' : 'A') + '|B|C\r\n---|---|---\r\n'
        + (tag === 'td' ? '复写' : '甲') + '|乙|丙\n丁|戊|己');
    });
}
