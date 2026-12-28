// From the repository root after building. The child inherits no instance
// settings. Its database, credentials, exports and backups are disposable.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempDisposableSync, realpathSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Agents, createLibrary, OwnerAuth } from '../packages/core/dist/index.js';
import { inspectStorage, openStorage, rehearseBackup } from '../packages/database/dist/index.js';

const seconds = Number(process.argv[2] ?? 600);
assert.ok(Number.isInteger(seconds) && seconds >= 1 && seconds <= 36000, 'Choose 1–36000 seconds.');
const stamp = (baseVersion = 0) => ({ requestId: randomUUID(), baseVersion });

async function seed(path) {
  const db = openStorage(path);
  const library = createLibrary(db.documents);
  try {
    const auth = new OwnerAuth(db.auth);
    const login = await auth.authenticate('setup', { code: auth.issueCode('setup'), username: 'sample', password: randomUUID() });
    assert.ok(typeof login !== 'string');
    const owner = db.auth.owner().id;
    const root = library.commands.write(owner, null, { ...stamp(), title: '交接记录', markdown: '初稿' });
    const reader = new Agents(db.agents).create(owner, { name: 'Reader', access: 'read', rootId: root.id });
    library.commands.write(owner, null, { ...stamp(), title: root.title, markdown: '另一个项目' });
    for (let i = 0; i < 64; i++) {
      library.commands.write(owner, null, { ...stamp(), parentId: root.id, title: '检查记录 ' + i, markdown: '离线验证' });
    }
    return { id: root.id, token: login.token, key: reader.apiKey };
  } finally {
    library.attachments.close();
    db.close();
  }
}

async function run(root) {
  const data = join(root, 'data'), backups = join(root, 'backups'), exports = join(root, 'exports');
  const { id, token, key } = await seed(data);
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = String(probe.address().port);
  await new Promise(done => probe.close(done));
  const origin = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [resolve('apps/server/dist/main.js')], {
    cwd: root, env: { PRISM_SERVER_PORT: port, PRISM_SERVER_DATA_DIR: data, PRISM_LOCAL_MCP: '1',
      PRISM_EXPORT_DIR: exports, PRISM_BACKUP_DIR: backups },
  });
  let loggedSecret = false;
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    if ([token, key].some(secret => chunk.includes(secret))) loggedSecret = true;
  });
  const exit = once(child, 'close');
  const times = [];
  let rounds = 0, saves = 0, reads = 0, exported = 0;
  const route = '/api/v1/documents/' + id;
  const web = { cookie: 'prism_session=' + token, origin, 'x-prism-request': 'web' };
  async function request(path, body, expected = 200) {
    const mcp = path === '/mcp';
    const headers = mcp ? { authorization: 'Bearer ' + key, accept: 'application/json, text/event-stream' } : web;
    const start = performance.now();
    const response = await fetch(origin + path, {
      method: !body ? 'GET' : path === route ? 'PATCH' : 'POST',
      headers: body ? { ...headers, 'content-type': 'application/json' } : headers,
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000), redirect: 'error',
    });
    assert.equal(response.status, expected, 'Unexpected HTTP status for ' + path.split('/')[1]);
    const text = await response.text();
    times.push(performance.now() - start);
    if (!mcp) return JSON.parse(text);
    const result = JSON.parse(text.match(/^data: (.+)$/m)?.[1] ?? text).result;
    assert.ok(result && !result.isError);
    return result.structuredContent;
  }
  let version = 1, markdown = '初稿', latest, files;
  try {
    const timeout = setTimeout(() => child.kill('SIGTERM'), 15000);
    try {
      assert.ok(await Promise.race([once(child.stdout, 'data').then(() => true), exit.then(() => false)]), 'Startup failed');
    } finally {
      clearTimeout(timeout);
    }
    const start = performance.now();
    let progress = 60000;
    do {
      if (!(rounds % 6)) {
        markdown = '核验批次 ' + ++saves + '，仅适用于合成样本。';
        const save = { ...stamp(version), markdown };
        const receipt = await request(route, save);
        assert.equal(receipt.version, ++version);
        assert.deepEqual(await request(route, save), receipt);
        assert.equal((await request(route, { ...stamp(version - 1), markdown: '过期提交' }, 409)).latest.version, version);
      }
      const [health, page, hits, maintenance, output] = await Promise.all([
        request('/health'), request(route), request('/api/v1/search', { query: '离线验证', limit: 10 }),
        request('/api/v1/maintenance'), request('/api/v1/exports'),
      ]);
      assert.equal(health.status, 'ok');
      assert.equal(page.version, version);
      assert.equal(page.markdown, markdown);
      assert.equal(hits.total, 64);
      const next = await request('/api/v1/search', { query: '离线验证', limit: 10, cursor: hits.next });
      assert.equal(new Set([...hits.items, ...next.items].map(item => item.id)).size, 20);
      assert.ok(!['failed', 'conflict'].includes(output.state), 'Export ' + output.state + ' at round ' + rounds);
      if (output.completedGeneration > exported) exported = output.completedGeneration;
      assert.ok(!maintenance.check.error && !maintenance.backup.error);
      if (!(rounds % 4)) {
        const context = await request('/mcp', { jsonrpc: '2.0', method: 'tools/call', id: 1,
          params: { name: 'prism_search', arguments: { query: '交接记录', context_chars: 128 } } });
        assert.equal(context.total, 1);
        assert.equal(context.items[0].id, id);
        assert.equal(context.items[0].version, version);
        assert.equal(context.items[0].context.text, markdown);
        reads++;
      }
      rounds++;
      const elapsed = performance.now() - start;
      if (elapsed >= progress) {
        console.error(JSON.stringify({ seconds: Math.round(elapsed / 1000), rounds, saves, reads, exported }));
        progress += 60000;
      }
      await sleep(500);
    } while (performance.now() - start < seconds * 1000);
    for (let n = 0; n < 60; n++) {
      const maintenance = await request('/api/v1/maintenance');
      const output = await request('/api/v1/exports');
      if (maintenance.latest && maintenance.inspection && output.state === 'current') {
        latest = maintenance.latest;
        files = output.files;
        break;
      }
      await sleep(250);
    }
    assert.ok(latest && files >= 65, 'Automatic backup, check or export incomplete');
    const target = readdirSync(exports, { recursive: true }).find(file => file.endsWith(id + '.md') && !file.includes('history'));
    assert.ok(target && readFileSync(join(exports, target), 'utf8').includes(markdown), 'Export missed the latest revision');
  } finally {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 15000);
    const [code] = await exit;
    clearTimeout(deadline);
    assert.equal(code, 0);
    assert.equal(loggedSecret, false);
  }
  const current = inspectStorage(data);
  const restored = rehearseBackup(join(backups, latest.name));
  assert.equal(current.schema, restored.schema);
  const db = openStorage(data, { create: false });
  try {
    const app = createLibrary(db.documents);
    try {
      const owner = db.auth.owner().id;
      assert.equal(app.queries.read(owner, id).markdown, markdown);
      assert.equal(app.queries.revision(owner, id, '1').markdown, '初稿');
    } finally { app.attachments.close(); }
  } finally { db.close(); }
  times.sort((a, b) => a - b);
  const at = q => +times[Math.ceil(times.length * q) - 1].toFixed(2);
  return { node: process.version, seconds, rounds, saves, replays: saves, rejectedConflicts: saves,
    mcpReads: reads, requests: times.length, p50Ms: at(0.5), p95Ms: at(0.95), maxMs: at(1), version, files, current, restored };
}

const temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'prism-stability-'));
try {
  console.log(JSON.stringify(await run(temp.path)));
} finally {
  temp.remove();
}
