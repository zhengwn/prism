import { expect, type Locator, type Page } from '@playwright/test';
import { button, edit, editable, leaf, test, visual } from '../helpers/visual.js';

async function selectLeaf(page: Page, field: Locator, text: string) {
  await field.click();
  await page.keyboard.press('ControlOrMeta+a');
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(text);
}

async function save(page: Page) {
  await button(page, '保存').click();
  await expect(page.getByText(/更新 · 第 2 版$/)).toBeVisible();
}

for (const prefix of ['>', '> >']) {
  test('the first click after erasing a paragraph keeps the next paragraph in ' + prefix + ' focused',
    async ({ page, library }) => {
      const source = [prefix + ' **首段**', prefix, prefix + ' 第二段', prefix, prefix + ' 尾段'].join('\r\n') + '\n\n引用外。';
      const doc = library.add('连续编辑引用', source);
      await edit(page, library, doc);
      const quote = prefix === '>' ? 'blockquote' : 'blockquote blockquote';
      await selectLeaf(page, leaf(page, quote + ' strong', '首段'), '首段');
      await page.keyboard.press('Backspace');
      const second = leaf(page, quote + ' p', '第二段');
      await second.click();
      await expect(second).toBeFocused();
      // Never refocus through locator.press or fill, even when the first paragraph disappeared.
      await page.keyboard.type('X');
      await save(page);
      const saved = library.read(doc.id).markdown;
      expect(saved.split('\r\n')[2]).toContain('X');
      expect(saved.replace('X', '')).toBe(source.replace('**首段**', ''));
      await expect(page.locator('article ' + quote + ' p')).toHaveText([/X/, '尾段']);
    });
}

async function insertReference(page: Page) {
  const picker = page.getByRole('dialog', { name: '插入文档链接' });
  await picker.getByRole('button', { name: /引用目标/ }).click();
  await picker.getByRole('button', { name: '插入链接', exact: true }).click();
  await expect(picker).toHaveCount(0);
}

for (const method of ['toolbar', 'typed brackets']) {
  test('replacing a selected bold leaf via ' + method + ' preserves the marks without first erasing it',
    async ({ page, library }) => {
      const target = library.add('引用目标', '依据');
      const doc = library.add('直接替换粗体', '前**待替换**后');
      await edit(page, library, doc);
      await selectLeaf(page, leaf(page, 'strong', '待替换'), '待替换');
      if (method === 'toolbar') await button(page, '插入文档链接').click();
      else await page.keyboard.type('[[');
      await insertReference(page);
      await expect(visual(page).locator('strong')).toHaveText('引用目标');
      await save(page);
      const href = '#doc/' + target.id;
      const paragraph = page.locator('article .markdown p');
      await expect(paragraph).toHaveText('前引用目标后');
      await expect(paragraph.locator('a')).toHaveAttribute('href', href);
      await expect(paragraph.locator('a strong')).toHaveText('引用目标');
      expect(library.read(doc.id).markdown).toBe('前[**引用目标**](' + href + ')后');
    });
}

test('a toolbar link in a partial bold selection leaves the rest of the bold text intact', async ({ page, library }) => {
  const target = library.add('引用目标', '依据');
  const doc = library.add('局部替换粗体', '前**甲待换乙**后');
  await edit(page, library, doc);
  await selectLeaf(page, leaf(page, 'strong', '甲待换乙'), '甲待换乙');
  for (const key of ['ArrowLeft', 'ArrowRight', 'Shift+ArrowRight', 'Shift+ArrowRight']) {
    await page.keyboard.press(key);
  }
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe('待换');
  await button(page, '插入文档链接').click();
  await insertReference(page);
  await save(page);
  const strong = page.locator('article .markdown strong');
  await expect(strong).toHaveText('甲引用目标乙');
  await expect(strong.locator('a')).toHaveText('引用目标');
  expect(library.read(doc.id).markdown).toBe('前**甲[引用目标](#doc/' + target.id + ')乙**后');
});

const shortRows = [
  ['leading space', ' ABC'],
  ['trailing space', 'ABC '],
  ['full-width space', '\u3000ABC'],
  ['line break', 'ABC\nDEF'],
  ['trailing break', 'ABC\n'],
  ['second trailing break', 'ABC\n\n'],
  ['single space', ' '],
  ['spaces only', '  '],
  ['multiple breaks and a pipe', 'A\nB|C\nD'],
] as const;

for (const [tag, index, value] of [['th', 0, 'ABC '], ['td', 0, ' ABC'], ['th', 1, ' XYZ ']] as const) {
  test('clearing a padded ' + tag + ' at column ' + index + ' preserves both columns', async ({ page, library }) => {
    const doc = library.add('首尾单元格', 'A|B\n---|---\n甲|乙');
    await edit(page, library, doc);
    const field = visual(page).locator(tag).nth(index).locator(editable);
    await field.fill(value);
    await page.getByLabel('文档标题').focus();
    await field.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await save(page);
    await expect(page.locator('article th')).toHaveText([tag === 'th' && !index ? '' : 'A', index ? '' : 'B']);
    await expect(page.locator('article tbody td')).toHaveText([tag === 'td' ? '' : '甲', '乙']);
  });
}

for (const [name, text] of shortRows) {
  for (const finish of ['undo', 'redo']) {
    test('repeated short-row ' + finish + ' across focus changes preserves source with a ' + name,
      async ({ page, library }) => {
        const source = '| A | B | C |\r\n| --- | --- | --- |\r\n| 甲 |\n\n后文';
        const doc = library.add('短行编辑记录', source);
        await edit(page, library, doc);
        const cells = visual(page).locator('tbody td');
        const field = cells.last().locator(editable);
        const title = page.getByLabel('文档标题');
        await field.click();
        for (const char of text) {
          if (char === '\n') await page.keyboard.press('Enter');
          else await page.keyboard.type(char);
        }
        for (let cycle = 0; cycle < 2; cycle++) {
          await title.click();
          await expect(cells).toHaveText(['甲', '', text.trim()]);
          await field.click();
          // Native undo may group Enter separately from typing. Replay exactly the
          // number of undo commands it took to reach the original empty cell.
          let steps = 0;
          while (steps < text.length && await field.textContent()) {
            await page.keyboard.press('ControlOrMeta+z');
            steps++;
          }
          expect(steps).toBeGreaterThan(0);
          await expect(field).toHaveText('');
          if (cycle === 1 && finish === 'undo') break;
          await title.click();
          await expect(cells).toHaveText(['甲', '', '']);
          await field.click();
          for (let step = 0; step < steps; step++) await page.keyboard.press('ControlOrMeta+Shift+z');
          await expect(cells).toHaveText(['甲', '', text.trim()]);
        }
        await save(page);
        const filled = source.replace('| 甲 |', '| 甲 | | ' + text.replaceAll('\n', '&#10;').replaceAll('|', '\\|') + '|');
        expect(library.read(doc.id).markdown).toBe(finish === 'undo' ? source : filled);
      });
  }
}

test('plain brackets do not join into a link and adjacent strikethroughs stay marked', async ({ page, library }) => {
  const doc = library.add('格式边界', '[资料]~~旧~~(v1)\n\n~~甲~~**删除**~~乙~~');
  await edit(page, library, doc);
  await selectLeaf(page, leaf(page, 'del', '旧'), '旧');
  await page.keyboard.press('Backspace');
  await page.getByLabel('文档标题').focus();
  await selectLeaf(page, leaf(page, 'strong', '删除'), '删除');
  await page.keyboard.press('Backspace');
  await save(page);
  await expect(page.locator('article .markdown p')).toHaveText(['[资料](v1)', '甲乙']);
  await expect(page.locator('article .markdown del')).toHaveText('甲乙');
  await expect(page.locator('article .markdown a')).toHaveCount(0);
});

test('a join with no lossless Markdown spelling keeps the source and selects the original span', async ({ page, library }) => {
  const source = '前文\r\n\r\n`甲`~~旧~~`乙`';
  const doc = library.add('行内代码边界', source);
  await edit(page, library, doc);
  await selectLeaf(page, leaf(page, 'del', '旧'), '旧');
  await page.keyboard.press('Backspace');
  const textarea = page.getByLabel('文档正文');
  await expect(textarea).toBeFocused();
  await expect(page.getByText(/直接删除会改变相邻内容/)).toBeVisible();
  await expect(textarea).toHaveValue(source.replaceAll('\r\n', '\n'));
  expect(await textarea.evaluate(el => el instanceof HTMLTextAreaElement
    && el.value.slice(el.selectionStart, el.selectionEnd))).toBe('~~旧~~');
  await page.keyboard.insertText(' ');
  await expect(page.getByText(/直接删除会改变相邻内容/)).toHaveCount(0);
  await save(page);
  await expect(page.locator('article .markdown code')).toHaveText(['甲', '乙']);
  expect(library.read(doc.id).markdown).toBe(source.replace('~~旧~~', ' '));
});

for (const mark of ['**', '***']) {
  test('deleting between marked brackets and parentheses does not create a link ' + mark, async ({ page, library }) => {
    const line = mark + '[文档]' + mark + '~~旧~~' + mark + '(v1)' + mark;
    const doc = library.add('版本标记', '前文\r\n\r\n' + line + '\n\n[参考](https://example.invalid)');
    await edit(page, library, doc);
    await selectLeaf(page, leaf(page, 'del', '旧'), '旧');
    await page.keyboard.press('Backspace');
    await page.getByLabel('文档标题').focus();
    await expect(visual(page).locator('p').nth(1)).toHaveText('[文档](v1)');
    await save(page);
    const text = page.locator('article .markdown p').nth(1);
    await expect(text).toHaveText('[文档](v1)');
    await expect(text.locator('a')).toHaveCount(0);
    expect((await text.locator('strong').allTextContents()).join('')).toBe('[文档](v1)');
    const saved = library.read(doc.id).markdown;
    expect(saved.startsWith('前文\r\n\r\n')).toBe(true);
    expect(saved.endsWith('\n\n[参考](https://example.invalid)')).toBe(true);
  });

  test('deleting between marked code spans keeps both code spans ' + mark, async ({ page, library }) => {
    const doc = library.add('代码片段', mark + '`甲`' + mark + '~~旧~~' + mark + '`乙`' + mark);
    await edit(page, library, doc);
    await selectLeaf(page, leaf(page, 'del', '旧'), '旧');
    await page.keyboard.press('Backspace');
    await save(page);
    await expect(page.locator('article .markdown p')).toHaveText('甲乙');
    await expect(page.locator('article .markdown strong code')).toHaveText(['甲', '乙']);
  });
}
