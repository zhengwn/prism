import { randomUUID } from 'node:crypto';
import { expect, onTestFinished, test } from 'vitest';
import { Agents, createLibrary } from '../../packages/core/src/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';

const owner = 'owner';
const stamp = (baseVersion = 0) => ({ baseVersion, requestId: randomUUID() });

function fixture() {
  const db = openMemoryStorage();
  db.auth.createOwner(owner, 'Tester', 'disabled');
  const app = createLibrary(db.documents);
  onTestFinished(() => { app.attachments.close(); db.close(); });
  const agents = new Agents(db.agents);
  const add = (title: string, markdown: string, parentId: string | null = null) =>
    app.commands.write(owner, null, { ...stamp(), parentId, title, markdown });
  const grant = (rootId: string, access: 'read' | 'write') =>
    agents.authenticate(agents.create(owner, { name: randomUUID(), rootId, access }).apiKey);
  return { app, add, grant };
}

test('a spoken handoff retains the project, failure, platform and current owner correction', async () => {
  const { app, add, grant } = fixture();
  const project = add('Orion', '');
  const other = add('Orion2', '');
  const writer = grant(project.id, 'write');
  const reader = grant(project.id, 'read');
  const title = '桌面应用交付环境复盘';
  const issue = '干净环境安装后无法启动。补齐运行时后再发布。';
  const first = app.commands.write(writer, null, { ...stamp(), parentId: project.id, title,
    markdown: issue + '\n\n全部机型验证通过。Windows 可以发布。' });
  const correction = '仅在测试机 A 上验证了首次离线启动。Windows 尚未验证。';
  app.commands.write(owner, first.id, { ...stamp(1), markdown: issue + '\n\n' + correction });
  add(title, issue + 'Windows 可以发布。', other.id);
  add('安装记录', 'Windows 安装后启动正常。', project.id);
  add('发布说明', issue, project.id);
  const query = 'Orion 上次装好后为什么打不开？Windows 也可以发了吗？';
  for (const actor of [reader, owner]) {
    const result = await app.discovery.run(actor, { query });
    expect(result).toMatchObject({ expanded: true, total: 1, items: [{ id: first.id, version: 2 }] });
    const joined = query.replaceAll(' ', '');
    expect((await app.discovery.run(actor, { query: joined })).items).toEqual(result.items);
    expect((await app.discovery.run(actor, { query: joined.replace('Windows', 'Linux') })).total).toBe(0);
    const hit = result.items[0]!;
    expect(app.queries.read(actor, hit.id, undefined, hit.version).markdown).toContain(correction);
    expect((await app.discovery.run(actor, { query, strict: true })).total).toBe(0);
    expect((await app.discovery.run(actor, { query: query.replace('Windows', 'Linux') })).total).toBe(0);
    expect((await app.discovery.run(actor, { query: '全部机型验证通过' })).total).toBe(0);
  }
  expect((await app.discovery.run(reader, { query: query.replace('Orion', 'Orion2') })).total).toBe(0);
});

test('spoken durations stay contiguous and do not combine unrelated software and product names', async () => {
  const { app, add, grant } = fixture();
  const root = add('产品开发', '');
  const reader = grant(root.id, 'read');
  const expected = add('三天开发旅行记账应用', '试用记录', root.id);
  add('十三天做了旅行记账应用', '其他记录', root.id);
  add('三天半做了旅行记账应用', '延期', root.id);
  add('三天做了汽车记账应用', '其他主题', root.id);
  add('三天做了旅行记账练习', '单独介绍了一款天气软件。', root.id);
  const digits = add('2天开发旅行记账应用', '', root.id);
  add('2人用4天做了旅行记账应用', '', root.id);
  for (const [duration, target] of [['三天', expected], ['2天', digits]] as const) {
    const query = '听说有人用' + duration + '做了一个旅行记账软件';
    expect(await app.discovery.run(reader, { query })).toMatchObject({ expanded: true, total: 1, items: [{ id: target.id }] });
    expect((await app.discovery.run(reader, { query: query + '吗？' })).items.map(hit => hit.id)).toEqual([target.id]);
    expect((await app.discovery.run(reader, { query, strict: true })).total).toBe(0);
  }
});

test('a vague recollection must still match the time spent and the actual product', async () => {
  const { app, add, grant } = fixture();
  const root = add('开发研究', '');
  const reader = grant(root.id, 'read');
  const note = add('两天开发记账应用', '演示只涉及原型。', root.id);
  add('三天做了记账应用', '另一场演示。', root.id);
  add('两天做了天气软件', '天气预报原型。', root.id);
  add('两天做了记账练习', '行李已装好。', root.id);
  add('原型两天，上线三个月', '讨论长期维护成本。', root.id);
  const query = '好像有人用两天做了记账软件';
  expect(await app.discovery.run(reader, { query })).toMatchObject({ expanded: true, total: 1, items: [{ id: note.id }] });
  for (const missing of ['安装', '两天开发出行软件', '听说有人用七天做了记账软件', '记得有人用两天做了聊天应用']) {
    expect((await app.discovery.run(reader, { query: missing })).total).toBe(0);
  }
});
