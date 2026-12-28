// Run after tsc -b. Only synthetic data and in-process MCP requests, no listener or model.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../apps/server/dist/app.js';
import { Agents, createLibrary } from '../packages/core/dist/index.js';
import { openMemoryStorage } from '../packages/database/dist/index.js';
import { reuseQuestions } from './reuse-questions.mjs';

const args = process.argv.slice(2);
assert.ok(!args.length || (args.length === 1 && args[0] === '--baseline'), 'Use --baseline or no options.');
const compare = !args.includes('--baseline');
const documentBudget = 128;
const sourceBudget = 512;
const host = '127.0.0.1:8787';
const owner = 'owner';
const stamp = (baseVersion = 0) => ({ baseVersion, requestId: randomUUID() });
const storage = openMemoryStorage();
const app = buildApp({ storage, localMcp: true });
const library = createLibrary(storage.documents);
const agents = new Agents(storage.agents);

// Count the reader's tool calls only. Count structured JSON once and separately
// measure the full response body, including the SDK's second copy as text.
function client(key, forbidden = []) {
  const stats = { calls: 0, characters: 0, utf8Bytes: 0, responseBytes: 0, tools: [] };
  async function call(name, input) {
    const response = await app.inject({
      method: 'POST', url: '/mcp', remoteAddress: '127.0.0.1',
      headers: { host, accept: 'application/json, text/event-stream', authorization: 'Bearer ' + key },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } },
    });
    assert.equal(response.statusCode, 200);
    for (const value of [key, ...forbidden]) assert.ok(!response.body.includes(value), name);
    const { result, error } = JSON.parse(response.body.match(/^data: (.+)$/m)?.[1] ?? response.body);
    assert.equal(error, undefined);
    assert.ok(!result.isError, name + ' failed: ' + result.structuredContent?.code);
    const json = JSON.stringify(result.structuredContent);
    assert.equal(result.content[0].text, json);
    stats.calls++;
    stats.tools.push(name);
    stats.characters += Array.from(json).length;
    stats.utf8Bytes += Buffer.byteLength(json);
    stats.responseBytes += response.rawPayload.length;
    return result.structuredContent;
  }
  return { call, stats };
}

function verifySnapshot(source, id, version) {
  assert.equal(source.snapshotPath, '#source/' + id + '/snapshots/' + version);
  assert.equal(source.snapshotUrl, 'http://' + host + '/' + source.snapshotPath);
}

async function scenario() {
  storage.auth.createOwner(owner, 'Tester', 'disabled');
  const add = (title, markdown) => library.commands.write(owner, null, { ...stamp(), title, markdown });
  const root = add('Atlas', '交付项目');
  const hidden = add('交付复盘', '安装后无法启动。未公开批次的决定。');
  const a = agents.create(owner, { name: 'A', rootId: root.id, access: 'write' });
  const b = agents.create(owner, { name: 'B', rootId: root.id, access: 'read' });
  const { call: write } = client(a.apiKey);
  const quote = '编号 S17，测试机 A 离线首启通过。';
  const title = '现场验证记录';
  const first = await write('prism_collect_source', {
    request_id: randomUUID(), document_id: root.id, document_version: 1, title, text: quote,
  });
  const citation = { sourceId: first.id, snapshot: 1, locator: '第 1 段', quote };
  const log = '准备工作已完成。'.repeat(1100) + '\n\n';
  const created = await write('prism_create_document', {
    request_id: randomUUID(), parent_id: root.id, title: hidden.title, citation,
    body: log + '安装后无法启动。旧结论是所有平台都能发布。',
  });
  const correction = '安装后无法启动。将运行时打入安装包后，只验证了测试机 A 的 macOS 首次离线启动。Windows 与升级均未验证。';
  const page = library.commands.write(owner, created.documentId, { ...stamp(created.revision), markdown: log + correction });
  library.reviews.confirm(owner, page.id, stamp(page.version));
  // The relevant excerpt itself exceeds the 250-code-point search snippet.
  const tail = '校准批号 JF-17 的复测日期为九月三日。' +
    Array.from({ length: 16 }, (_, i) => '标样 ' + (i + 1) + ' 号已复核，结果在允许范围内。').join('') +
    '结论只适用于室温标样，未测试低温。';
  assert.ok(Array.from(tail).length > 250);
  const address = 'https://lab.example.invalid/second';
  const latest = await write('prism_append_source', {
    request_id: randomUUID(), source_id: first.id, base_version: 1, title: '仪器校准日志',
    author: '实验组', url: address, text: '例行检查无异常。'.repeat(4100) + '\n' + tail,
  });
  assert.equal(latest.version, 2);
  agents.revoke(owner, a.connection.id);

  const forbidden = [hidden.id, '未公开批次', '旧结论'];
  const request = { query: '安装后无法启动', kind: 'document', limit: 1 };
  async function handoff(expand, revoked = false) {
    const { call, stats } = client(b.apiKey, revoked ? [...forbidden, first.id, quote, title] : forbidden);
    const answer = await call('prism_search', { ...request, ...(expand && { context_chars: documentBudget }) });
    assert.equal(answer.total, 1);
    const [hit] = answer.items;
    assert.equal(hit.id, page.id);
    assert.equal(hit.version, 2);
    assert.ok(hit.anchorId);
    const read = expand ? hit : await call('prism_read_document', {
      document_id: hit.id, revision: hit.version, anchor_id: hit.anchorId,
    });
    const doc = expand ? hit.context : read;
    if (expand) {
      assert.ok(doc.text.includes(correction));
      assert.ok(Array.from(doc.text).length + (revoked ? 0 : Array.from(quote).length) <= documentBudget);
      assert.equal(doc.truncated, true);
      assert.equal(doc.citationsTruncated, false);
    } else {
      assert.equal(doc.revision, hit.version);
      assert.ok(doc.body.includes(correction));
    }
    assert.deepEqual(doc.author, { type: 'owner' });
    assert.equal(doc.confirmed, true);
    assert.equal(read.referencePath, '#doc/' + hit.id + '/revisions/2/anchors/' + hit.anchorId);
    assert.equal(read.url, 'http://' + host + '/' + read.referencePath);
    if (revoked) {
      assert.deepEqual(doc.citations ?? [], []);
      return stats;
    }
    assert.equal(doc.citations.length, 1);
    const [pin] = doc.citations;
    assert.equal(pin.quoteOmitted, undefined);
    for (const [key, value] of Object.entries(citation)) assert.equal(pin[key], value);
    const original = expand ? pin : await call('prism_read_source', { source_id: pin.sourceId, snapshot: pin.snapshot });
    assert.equal(original.title, title);
    assert.equal(original.currentVersion, 2);
    if (!expand) {
      assert.equal(original.id, first.id);
      assert.equal(original.version, 1);
      assert.equal(original.text, pin.quote);
    }
    verifySnapshot(original, first.id, 1);
    return stats;
  }

  async function longSource(expand) {
    const { call, stats } = client(b.apiKey, forbidden);
    const answer = await call('prism_search', { query: '校准批号', kind: 'source', limit: 1,
      ...(expand && { context_chars: sourceBudget }) });
    assert.equal(answer.total, 1);
    const [hit] = answer.items;
    assert.equal(hit.id, first.id);
    assert.equal(hit.version, 2);
    assert.ok(!hit.snippet.includes(tail));
    if (expand) {
      assert.ok(hit.context.text.includes(tail));
      assert.ok(Array.from(hit.context.text).length <= sourceBudget);
      assert.equal(hit.context.truncated, true);
      assert.equal(hit.context.author, '实验组');
      assert.equal(hit.context.originUrl, address);
      verifySnapshot(hit, first.id, 2);
    } else {
      let text = '', source;
      do {
        source = await call('prism_read_source', { source_id: hit.id, snapshot: hit.version,
          max_chars: 32000, cursor: source?.nextCursor });
        text += source.text;
      } while (!text.includes(tail) && source.nextCursor);
      assert.ok(text.includes(tail));
      assert.equal(source.author, '实验组');
      assert.equal(source.url, address);
      verifySnapshot(source, first.id, 2);
    }
    return stats;
  }
  async function empty(expand) {
    const { call, stats } = client(b.apiKey, forbidden);
    const result = await call('prism_search', { query: '未公开批次', limit: 1, ...(expand && { context_chars: documentBudget }) });
    assert.equal(result.total, 0);
    assert.deepEqual(result.items, []);
    return stats;
  }
  const run = async expand => ({ handoff: await handoff(expand), source: await longSource(expand), empty: await empty(expand) });
  const baseline = await run(false);
  const context = compare && await run(true);
  const { baseVersion, sourceVersion } = library.sources.permissions(owner, first.id);
  library.sources.grant(owner, first.id, { ...stamp(baseVersion), sourceVersion, agentId: b.connection.id, access: 'none' });
  baseline.revoked = await handoff(false, true);
  if (context) context.revoked = await handoff(true, true);
  return { node: process.version, baseline, ...(context && { documentBudget, sourceBudget, context }) };
}

try {
  console.log(JSON.stringify({ ...await scenario(), questions: await reuseQuestions() }, null, 2));
} finally {
  library.attachments.close();
  await app.close();
}
