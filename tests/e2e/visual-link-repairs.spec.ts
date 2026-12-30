import { expect, type Page } from '@playwright/test';
import { button, edit, editable, leaf, test, visual } from '../helpers/visual.js';

async function insert(page: Page, typed: boolean) {
  if (typed) await page.keyboard.type('[[');
  else await button(page, '插入文档链接').click();
  const picker = page.getByRole('dialog', { name: '插入文档链接' });
  await picker.getByRole('button', { name: /参考文档/ }).click();
  await picker.getByRole('button', { name: '插入链接', exact: true }).click();
  await expect(picker).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
}

for (const [scenario, selection, suffix, typed] of [
  ['plain caret', '', '', false],
  ['typed brackets', '', '', true],
  ['partial selection', '旧内容', '', false],
  ['caret before prose', '', '后文', true],
  ['bold before punctuation', '**提示**', '。', false],
  ['bold before prose', '**提示**', '后文', true],
  ['table cell', '', '', false],
] as const) {
  test('the prefix before a document link stays editable after saving with ' + scenario, async ({ page, library }) => {
    const target = library.add('参考文档', '依据');
    const table = scenario === 'table cell';
    const bold = selection === '**提示**';
    const body = '这段说明!' + selection + suffix;
    const doc = library.add('感叹号', table ? 'A|B\n---|---\n' + body + '|保留' : body);
    await edit(page, library, doc);
    const tag = table ? 'td' : 'p';
    const field = bold ? leaf(page, 'strong', '提示') : leaf(page, tag, '这段说明!');
    await field.click();
    await page.keyboard.press('ControlOrMeta+a');
    if (!bold) {
      await page.keyboard.press('ArrowRight');
      for (let i = 0; i < suffix.length; i++) await page.keyboard.press('ArrowLeft');
      for (let i = 0; i < selection.length; i++) await page.keyboard.press('Shift+ArrowLeft');
    }
    await insert(page, typed);
    await button(page, '保存').click();
    const article = page.locator('article .markdown');
    const content = article.locator(tag).first();
    await expect(content).toHaveText('这段说明!参考文档' + suffix);
    await button(page, '编辑').click();
    const prefix = leaf(page, tag, '这段说明!');
    await prefix.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.insertText('补充');
    await button(page, '保存').click();
    await expect(content).toHaveText('补充这段说明!参考文档' + suffix);
    await expect(content.getByRole('link')).toHaveAttribute('href', '#doc/' + target.id);
    await expect(article.locator('img')).toHaveCount(0);
    if (bold) await expect(content.locator('strong a, a strong')).toHaveText('参考文档');
    if (table) await expect(article.locator('td').nth(1)).toHaveText('保留');
  });
}

test('inserting again at an escaped exclamation preserves both neighbouring references', async ({ page, library }) => {
  const target = library.add('参考文档', '依据');
  const old = library.add('旧文档', '说明');
  const left = '[前文](#doc/' + old.id + ')';
  const right = '[后文](#doc/' + old.id + ')';
  const doc = library.add('连续插入', left + '警告\\!' + right);
  await edit(page, library, doc);
  await visual(page).locator(editable).filter({ hasText: '警告!' }).click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ArrowRight');
  await insert(page, false);
  await button(page, '保存').click();
  await expect(page.locator('article .markdown a')).toHaveText(['前文', '参考文档', '后文']);
  expect(library.read(doc.id).markdown).toBe(left + '警告\\![参考文档](#doc/' + target.id + ')' + right);
});

test('an indented table cell keeps its prefix, link and other rows through a second edit', async ({ page, library }) => {
  const target = library.add('参考文档', '依据');
  const doc = library.add('表格插入', 'A|B\n---|---\n甲|乙\n丙|丁');
  await edit(page, library, doc);
  const cell = visual(page).locator('td').first().locator(editable);
  await cell.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.insertText('    警告!');
  await insert(page, false);
  await button(page, '保存').click();
  await expect(page.locator('article .markdown td')).toHaveText(['警告!参考文档', '乙', '丙', '丁']);
  await button(page, '编辑').click();
  expect(await cell.textContent()).toBe('    警告!');
  await cell.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.insertText('重要');
  await button(page, '保存').click();
  await expect(page.locator('article .markdown td')).toHaveText(['警告重要!参考文档', '乙', '丙', '丁']);
  expect(library.read(doc.id).markdown).toContain('&#32;'.repeat(4) + '警告重要\\![参考文档](#doc/' + target.id + ')|乙');
});

test('editing the prefix can add a literal backslash and remove the bang without losing the link', async ({ page, library }) => {
  const target = library.add('参考文档', '依据');
  const href = '#doc/' + target.id;
  const doc = library.add('连续编辑', '警告\\![参考文档](' + href + ')');
  await edit(page, library, doc);
  for (const action of ['insert', 'remove']) {
    const field = leaf(page, 'p', '警告');
    await field.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ArrowRight');
    if (action === 'insert') {
      await page.keyboard.press('ArrowLeft');
      await page.keyboard.insertText('\\');
    } else await page.keyboard.press('Backspace');
    await page.getByLabel('文档标题').focus();
    await expect(field).toHaveText(action === 'insert' ? '警告\\!' : '警告\\');
  }
  await button(page, '保存').click();
  await expect(page.locator('article .markdown a')).toHaveAttribute('href', href);
  expect(library.read(doc.id).markdown).toBe('警告\\\\[参考文档](' + href + ')');
});

test('a source selection starting after the image marker cannot replace the whole image', async ({ page, library }) => {
  library.add('参考文档', '依据');
  const original = '![图示](example.png)';
  const doc = library.add('选择图片内部', original);
  await edit(page, library, doc);
  await button(page, 'Markdown 源码').click();
  const source = page.getByLabel('文档正文');
  await source.focus();
  await source.evaluate(el => {
    if (el instanceof HTMLTextAreaElement) el.setSelectionRange(1, el.value.length);
  });
  await button(page, '插入文档链接').click();
  const picker = page.getByRole('dialog', { name: '插入文档链接' });
  await picker.getByRole('button', { name: /参考文档/ }).click();
  await picker.getByRole('button', { name: '插入链接', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('请移出已有链接');
  await expect(source).toHaveValue(original);
});

for (const typed of [true, false]) {
  test('source insertion after a bang places the caret after the new link, typed=' + typed, async ({ page, library }) => {
    const target = library.add('参考文档', '依据');
    const doc = library.add('源码插入', '前言\r\n\r\n警告!后文');
    await edit(page, library, doc);
    await button(page, 'Markdown 源码').click();
    const source = page.getByLabel('文档正文');
    await source.focus();
    await source.evaluate(el => {
      if (el instanceof HTMLTextAreaElement) {
        const caret = el.value.indexOf('!') + 1;
        el.setSelectionRange(caret, caret);
      }
    });
    await insert(page, typed);
    await expect(source).toBeFocused();
    await page.keyboard.insertText('。');
    await button(page, '保存').click();
    await expect(page.locator('article .markdown a')).toHaveText('参考文档');
    expect(library.read(doc.id).markdown).toBe('前言\r\n\r\n警告\\![参考文档](#doc/' + target.id + ')。后文');
  });
}
