import { expect, test as base, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { buildApp } from '../../apps/server/dist/app.js';
import type { LibraryPage, MoveRequest, PermissionChange } from '../../packages/contracts/dist/index.js';
import { Agents, Documents, OwnerAuth, type AgentSession } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/dist/index.js';

interface Library {
  url: string;
  docs: Documents;
  agents: Agents;
  owner: string;
  agent: AgentSession;
  atlas: LibraryPage;
  boreal: LibraryPage;
  notes: LibraryPage;
  quote: LibraryPage;
  add: (title: string, parentId: string) => LibraryPage;
}

const test = base.extend<{ library: Library }>({
  library: async ({ context }, use) => {
    const storage = openMemoryStorage();
    const app = buildApp({ storage, localMcp: true, webRoot: resolve('apps/web/dist') });
    const url = await app.listen({ port: 0, host: '127.0.0.1' });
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
      const add = (title: string, parentId: string | null = null) => docs.write(owner, null, {
        parentId, title, markdown: '演练 ' + title, requestId: randomUUID(), baseVersion: 0,
      });
      const project = add('项目');
      const atlas = add('Atlas', project.id);
      const boreal = add('Boreal', project.id);
      const notes = add('验收记录', boreal.id);
      const quote = add('内部报价', boreal.id);
      const reader = agents.create(owner, { name: '读者 B', rootId: atlas.id });
      const agent = agents.authenticate(reader.apiKey);
      const { baseVersion, treeVersion } = docs.tree.permissions(owner, quote.id);
      docs.tree.apply(owner, quote.id, 'permissions', {
        baseVersion, treeVersion, agentId: reader.connection.id, setting: 'none', requestId: randomUUID(),
      });
      await use({ url, docs, agents, owner, agent, atlas, boreal, notes, quote, add });
    } finally {
      await context.close();
      app.server.closeAllConnections();
      await app.close();
    }
  },
});

test('a ten-level page opens with one detail request and keeps navigable breadcrumbs', async ({ page, library }) => {
  let leaf = library.atlas;
  for (let depth = 3; depth <= 10; depth++) leaf = library.add('第 ' + depth + ' 层', leaf.id);
  const reads: string[] = [];
  page.on('request', request => {
    const { pathname } = new URL(request.url());
    if (request.method() === 'GET' && /^\/api\/v1\/documents\/[^/]+$/.test(pathname)) reads.push(pathname);
  });
  await page.goto(library.url + '/#doc/' + leaf.id);
  await expect(page.getByRole('article').getByText(leaf.markdown, { exact: true })).toBeVisible();
  expect(reads).toEqual(['/api/v1/documents/' + leaf.id]);
  const header = page.getByRole('main').locator('header');
  await expect(header.getByRole('link', { name: '第 9 层' })).toBeVisible();
  await header.getByRole('link', { name: 'Atlas' }).click();
  await expect(page.getByRole('article').getByText(library.atlas.markdown, { exact: true })).toBeVisible();
});

test('an open tab can still navigate after a server rollback to plain page responses', async ({ page, library }) => {
  const { notes, boreal, url } = library;
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));
  await page.route(target => target.searchParams.get('ancestors') === '1', async route => {
    const legacy = new URL(route.request().url());
    legacy.search = '';
    await route.fulfill({ response: await route.fetch({ url: legacy.href }) });
  });
  await page.goto(url + '/#doc/' + notes.id);
  await expect(page.getByRole('article')).toContainText(notes.markdown);
  const header = page.getByRole('main').locator('header');
  await expect(header.getByRole('link', { name: '项目' })).toBeVisible();
  await header.getByRole('link', { name: boreal.title }).click();
  await expect(page.getByRole('article')).toContainText(boreal.markdown);
  expect(errors).toEqual([]);
});

async function preview(page: Page) {
  await page.getByRole('button', { name: '移动文档', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: '预览移动' })).toBeDisabled();
  await dialog.getByRole('button', { name: '展开「项目」' }).click();
  await dialog.getByRole('radio', { name: 'Atlas' }).check();
  await dialog.getByRole('button', { name: '预览移动' }).click();
  await expect(dialog.getByRole('button', { name: '确认移动' })).toBeDisabled();
  return dialog;
}

test('owner previews a whole branch, cancels, then accepts expanded access without overwriting exceptions', async ({ page, library }) => {
  const { url, docs, owner, agent, atlas, boreal, quote, notes } = library;
  const link = url + '/#doc/' + boreal.id;
  await page.goto(link);
  const dialog = await preview(page);
  await expect(dialog.getByText('共移动 3 篇文档')).toBeVisible();
  await expect(dialog.getByText('无权限 → 只读')).toHaveCount(2);
  await expect(dialog.getByText('例外不变 · 无权限')).toBeVisible();
  await expect(dialog.getByText(quote.title, { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: '取消' }).click();
  expect(docs.read(owner, boreal.id).parentId).toBe(boreal.parentId);
  expect(() => docs.read(agent, notes.id)).toThrow('missing');

  await preview(page);
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: '确认移动' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('link', { name: 'Atlas', exact: true })).toBeVisible();
  await expect(page.getByRole('navigation').getByRole('link', { name: 'Boreal', exact: true })).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveURL(link);
  expect(docs.read(agent, boreal.id)).toMatchObject({ parentId: atlas.id, version: 1 });
  expect(docs.read(agent, notes.id).title).toBe(notes.title);
  expect(() => docs.read(agent, quote.id)).toThrow('missing');
  await page.getByRole('button', { name: '移动文档' }).click();
  await dialog.getByRole('radio', { name: '顶层', exact: true }).check();
  await dialog.getByRole('button', { name: '预览移动' }).click();
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  await expect(dialog.getByText('只读 → 无权限')).toHaveCount(2);
  await dialog.getByRole('button', { name: '确认移动' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('link', { name: 'Atlas', exact: true })).toHaveCount(0);
  expect(docs.read(owner, boreal.id)).toMatchObject({ parentId: null, version: 1 });
  expect(() => docs.read(agent, notes.id)).toThrow('missing');
});

test('move preview separates new file readers from unchanged source access and rechecks approval on narrow screens', async ({ page, library }) => {
  const { url, docs, agents, owner, agent, atlas, boreal, notes } = library;
  const { id: reader } = agent.authorize();
  // A same-name connection outside the move is absent from the changes list.
  agents.create(owner, { name: '读者 B', rootId: boreal.parentId! });
  const name = 'report'.repeat(20) + '.txt';
  const file = docs.attachments.upload(owner, { id: randomUUID(), name, size: 1, offset: 0 }, Buffer.from('x'));
  const source = docs.sources.write(owner, null, {
    requestId: randomUUID(), title: '试验记录', text: '核对', baseVersion: 0, documentId: notes.id, documentVersion: 1,
  });
  docs.write(owner, notes.id, { requestId: randomUUID(), baseVersion: 1, uploadIds: [file.id],
    citation: { sourceId: source.id, snapshot: 1, locator: '第 1 页' } });
  await page.goto(url + '/#doc/' + boreal.id);
  const dialog = await preview(page);
  await expect(dialog.getByText(/共含 1 个文档附件，关联或引用 1 份独立资料/)).toBeVisible();
  await expect(dialog.getByText('读者 B · ' + reader.slice(0, 8), { exact: true }).first()).toBeVisible();
  await expect(dialog.getByText('该连接将能读取以下文档附件')).toBeVisible();
  await expect(dialog.getByText(name)).toBeVisible();
  await expect(dialog.getByRole('link', { name: /试验记录/ })).toHaveAttribute('href', '#source/' + source.id);
  await expect(dialog.getByText('关联并引用 · 无权限')).toBeVisible();
  await dialog.getByRole('checkbox').check();
  docs.sources.grant(owner, source.id, {
    requestId: randomUUID(), baseVersion: 1, sourceVersion: docs.sources.permissions(owner, source.id).sourceVersion,
    agentId: reader, access: 'read',
  });
  await dialog.getByRole('button', { name: '确认移动' }).click();
  await dialog.getByRole('button', { name: '重新预览' }).click();
  await expect(dialog.getByText('关联并引用 · 只读')).toBeVisible();
  await expect(dialog.getByRole('checkbox')).not.toBeChecked();
  await expect(dialog.getByRole('button', { name: '确认移动' })).toBeDisabled();
  await page.keyboard.press('Escape');
  expect(() => docs.read(agent, notes.id)).toThrow('missing');

  agents.create(owner, { name: '审核', rootId: atlas.id, access: 'suggest' });
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 760 });
  await page.getByRole('button', { name: 'Move document' }).click();
  await dialog.getByRole('button', { name: 'Expand 项目' }).click();
  await dialog.getByRole('radio', { name: 'Atlas' }).check();
  await dialog.getByRole('button', { name: 'Preview move' }).click();
  await expect(dialog.getByText('No access → Suggest only').first()).toBeVisible();
  await expect(dialog.getByText('Linked and cited · Read only')).toBeVisible();
  await expect(dialog.getByText('Linked and cited · No access')).toBeVisible();
  expect(await dialog.evaluate(node => [...node.querySelectorAll('fieldset'), node]
    .every(item => item.scrollWidth <= item.clientWidth))).toBe(true);
});

test('create access is distinguished from adding snapshots in the overview and both permission dialogs', async ({ page, library }) => {
  const { url, docs, agents, owner, boreal } = library;
  const { connection } = agents.create(owner, { name: '收录员', rootId: boreal.id, access: 'create' });
  const source = docs.sources.write(owner, null, {
    requestId: randomUUID(), baseVersion: 0, title: '手册', text: '原文', documentId: boreal.id, documentVersion: 1,
  });
  const label = '只读（新增权限不含追加快照）';
  await page.goto(url + '/#doc/' + boreal.id);
  await page.getByRole('button', { name: 'Agent 接入' }).click();
  const dialog = page.getByRole('dialog');
  const row = dialog.getByRole('group', { name: '收录员 · ' + connection.id.slice(0, 8) });
  await row.getByRole('button', { name: '当前授权' }).click();
  await expect(row.getByRole('region')).toContainText('可见入口 · 读取和新增');
  await expect(row.getByRole('region')).toContainText(label);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '文档权限' }).click();
  await dialog.getByRole('combobox').selectOption(connection.id);
  await dialog.getByRole('radio', { name: '无权限' }).check();
  await expect(dialog.getByRole('checkbox', { name: /手册/ })).toHaveAccessibleName(new RegExp(label));
  await page.keyboard.press('Escape');
  await page.goto(url + '/#source/' + source.id);
  await page.getByRole('button', { name: '资料权限' }).click();
  await dialog.getByLabel('Agent 连接').selectOption(connection.id);
  const level = dialog.getByLabel('资料访问权限');
  await expect(level).toHaveValue('create');
  await expect(level.locator('option:checked')).toHaveText(label);
});

test('a changed subtree requires a fresh preview and acceptance, then a lost reply retries only once', async ({ page, library }) => {
  const { url, docs, agent, boreal, add } = library;
  await page.goto(url + '/#doc/' + boreal.id);
  const dialog = await preview(page);
  const confirm = dialog.getByRole('button', { name: '确认移动' });
  const accept = dialog.getByRole('checkbox');
  await accept.check();
  const later = add('后加入的复盘', boreal.id);
  await confirm.click();
  await expect(dialog.getByRole('alert')).toContainText('文档、资料关联、快照或权限已变化');
  expect(() => docs.read(agent, later.id)).toThrow('missing');
  await dialog.getByRole('button', { name: '重新预览' }).click();
  await expect(dialog.getByText(later.title)).toBeVisible();
  await expect(accept).not.toBeChecked();
  await expect(confirm).toBeDisabled();
  const writes: MoveRequest[] = [];
  await page.route('**/documents/' + boreal.id + '/move', async route => {
    writes.push(route.request().postDataJSON());
    if (writes.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await accept.check();
  await confirm.click();
  await expect(dialog.getByRole('alert')).toContainText('无法确认保存结果');
  await expect(accept).toBeDisabled();
  await dialog.getByRole('button', { name: '重试移动' }).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(docs.read(agent, later.id).version).toBe(1);
});

test('permission changes show the connection ceiling, preserve exceptions and use one request on retry', async ({ page, library }) => {
  const { url, docs, agent, boreal, notes, quote } = library;
  await page.goto(url + '/#doc/' + boreal.id);
  await page.getByRole('button', { name: '文档权限' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('radio', { name: '继承' })).toBeChecked();
  await expect(dialog.getByText(/有 1 篇子文档跟随本页设置/)).toBeVisible();
  await dialog.getByText(/查看例外分支/).click();
  await expect(dialog.getByText(quote.title)).toBeVisible();
  await dialog.getByRole('radio', { name: '读写' }).check();
  await expect(dialog.getByText(/保存后权限 · 只读/)).toBeVisible();
  const writes: PermissionChange[] = [];
  await page.route('**/documents/' + boreal.id + '/permissions', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    writes.push(route.request().postDataJSON());
    if (writes.length > 1) return route.continue();
    await route.fetch();
    await route.abort();
  });
  await dialog.getByRole('button', { name: '保存权限' }).click();
  await expect(dialog.getByRole('alert')).toContainText('无法确认保存结果');
  await dialog.getByRole('button', { name: '重试保存' }).click();
  await expect(dialog.getByText('权限已保存。')).toBeVisible();
  await expect(dialog.getByRole('radio', { name: '读写' })).toBeChecked();
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(docs.read(agent, notes.id).title).toBe(notes.title);
  expect(() => docs.read(agent, quote.id)).toThrow('missing');
  await page.keyboard.press('Escape');
  await page.goto(url + '/#doc/' + notes.id);
  await page.getByLabel('语言').selectOption('en');
  await page.getByLabel('Dark').click();
  await page.setViewportSize({ width: 360, height: 810 });
  await page.getByRole('button', { name: 'Document permissions' }).click();
  await expect(dialog.getByText('Inherited from')).toBeVisible();
  await expect(dialog.getByText(boreal.title)).toBeVisible();
  await expect(dialog.getByRole('radio', { name: 'Inherit' })).toBeChecked();
  expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await dialog.getByRole('radio', { name: 'No access' }).check();
  await dialog.getByRole('button', { name: 'Save permissions' }).click();
  await expect(dialog.getByText('Permissions saved.')).toBeVisible();
  expect(() => docs.read(agent, notes.id)).toThrow('missing');
  await dialog.getByRole('radio', { name: 'Inherit' }).check();
  await dialog.getByRole('button', { name: 'Save permissions' }).click();
  await expect(dialog.getByText('Permissions saved.')).toBeVisible();
  expect(docs.read(agent, notes.id).version).toBe(1);
});

test('link, cite an older snapshot, detach, keep evidence and explicitly narrow source access', async ({ page, library }) => {
  const { docs, url, owner, agent, atlas, boreal } = library;
  const first = docs.sources.write(owner, null, { requestId: randomUUID(), baseVersion: 0,
    documentId: atlas.id, documentVersion: 1, title: '论文', text: '第一份依据' });
  docs.sources.write(owner, first.id, { requestId: randomUUID(), baseVersion: 1, title: '论文', text: '修订后的依据' });
  await page.goto(url + '/#doc/' + boreal.id);
  const section = page.getByRole('region', { name: '资料与附件' });
  await section.getByText('关联已有资料').click();
  await section.getByRole('button', { name: /论文/ }).click();
  await expect(section.getByRole('link', { name: '论文' })).toBeVisible();
  await section.getByText('引用快照').click();
  await expect(section.getByText('修订后的依据')).toBeVisible();
  await section.getByLabel('快照编号').fill('1');
  await expect(section.getByText('第一份依据')).toBeVisible();
  await section.getByLabel(/原文位置/).fill('第 12 页');
  await section.getByLabel(/原文摘录/).fill('猜测');
  await expect(section.getByText('保存引文')).toBeDisabled();
  await section.getByLabel(/原文摘录/).fill('第一份依据');
  await section.getByText('保存引文').click();
  const link = section.getByRole('link', { name: '第 12 页 · 第 1 份快照' });
  await expect(link).toHaveAttribute('href', '#source/' + first.id + '/snapshots/1');
  page.once('dialog', dialog => dialog.accept());
  await section.getByText('解除关联').click();
  await expect(section.getByRole('link', { name: '论文' })).toHaveCount(0);
  await expect(link).toBeVisible();
  await section.getByText('添加文档附件').click();
  await section.getByLabel('选择附件').setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('source') });
  await section.getByText('保存文档附件').click();
  await expect(section.getByRole('button', { name: '下载「notes.txt」' })).toBeVisible();
  await page.goto(url + '/#doc/' + boreal.id + '/revisions/2');
  await expect(page.getByRole('link', { name: '第 12 页 · 第 1 份快照' })).toBeVisible();
  await expect(page.getByRole('button', { name: '下载「notes.txt」' })).toHaveCount(0);
  await page.getByRole('button', { name: '比较版本', exact: true }).click();
  await expect(page.getByRole('button', { name: '下载「notes.txt」' })).toHaveCount(1);
  await expect(page.getByRole('link', { name: '第 12 页 · 第 1 份快照' })).toHaveCount(2);
  expect(docs.sources.read(agent, first.id).documents.map(item => item.id)).toEqual([atlas.id]);
  await page.goto(url + '/#doc/' + atlas.id);
  await page.getByRole('button', { name: '文档权限' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: '无权限' }).check();
  const sync = dialog.getByRole('checkbox', { name: /论文/ });
  await expect(sync).not.toBeChecked();
  await sync.check();
  await dialog.getByRole('button', { name: '保存权限' }).click();
  await expect(dialog.getByText('权限已保存。')).toBeVisible();
  expect(() => docs.sources.read(agent, first.id)).toThrow('missing');
  expect(docs.read(owner, boreal.id).citations).toEqual([{ sourceId: first.id, snapshot: 1, locator: '第 12 页', quote: '第一份依据' }]);
});
