// Only for a NEW disposable database. The generated owner password is discarded.
// Pipe the test instance's setup code to stdin. No production hosts or redirects.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import { text } from 'node:stream/consumers';
import { parseArgs } from 'node:util';

let stage = 'arguments';
const stamp = (baseVersion = 0) => ({ requestId: randomUUID(), baseVersion });

async function verify() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { synthetic: { type: 'boolean' }, oauth: { type: 'boolean' }, register: { type: 'boolean' }, port: { type: 'string' } },
  });
  assert.ok(values.synthetic && !process.stdin.isTTY && positionals.length === 2);
  const [origin, certificate] = positionals;
  const url = new URL(origin);
  assert.ok(url.protocol === 'https:' && url.origin === origin);
  assert.match(url.hostname, /^(?:localhost|[a-z0-9.-]+\.(?:invalid|test|localhost))$/);
  const port = Number(values.port ?? (url.port || 443));
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
  const ca = readFileSync(certificate);
  const setup = (await text(process.stdin)).trim();
  assert.match(setup, /^[A-Za-z0-9_-]{43}$/);

  async function send(path, { method, headers, body, status = 200 } = {}) {
    const payload = body === undefined ? undefined : body instanceof URLSearchParams ? body.toString() : JSON.stringify(body);
    const response = await new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port, servername: url.hostname, agent: false, ca, rejectUnauthorized: true,
        path, method: method ?? (payload === undefined ? 'GET' : 'POST'), signal: AbortSignal.timeout(30000),
        headers: { host: url.host, ...headers, ...(payload !== undefined && {
          'content-type': body instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json',
          'content-length': Buffer.byteLength(payload),
        }) },
      }, resolve);
      req.on('error', reject);
      req.end(payload);
    });
    const raw = await text(response);
    assert.equal(response.statusCode, status);
    assert.ok(!raw.includes(setup));
    return { headers: response.headers, json: () => JSON.parse(raw.match(/^data: (.+)$/m)?.[1] ?? raw) };
  }

  stage = 'fresh-database';
  const health = (await send('/health')).json();
  assert.equal(health.status, 'ok');
  assert.match(health.version, /^\d+\.\d+\.\d+$/);
  const initial = (await send('/api/v1/auth/session')).json();
  assert.ok(initial.state === 'setup' && !initial.temporary);
  const resource = origin + '/mcp';
  const accept = 'application/json, text/event-stream';
  const anonymous = await send('/mcp', { headers: { accept }, body: {}, status: 401 });
  const oauth = values.oauth || values.register;
  if (oauth) {
    stage = 'oauth-discovery';
    const metadata = '/.well-known/oauth-protected-resource/mcp';
    assert.ok(anonymous.headers['www-authenticate'].includes('resource_metadata="' + origin + metadata + '"'));
    const protectedResource = (await send(metadata)).json();
    assert.equal(protectedResource.resource, resource);
    assert.deepEqual(protectedResource.authorization_servers, [origin]);
    const issuer = (await send('/.well-known/oauth-authorization-server')).json();
    assert.equal(issuer.issuer, origin);
    assert.equal(issuer.authorization_endpoint, origin + '/auth');
    assert.equal(issuer.token_endpoint, origin + '/token');
    if (values.register) assert.equal(issuer.registration_endpoint, origin + '/register');
  }

  stage = 'owner-setup';
  const browser = { origin, 'x-prism-request': 'web' };
  const login = await send('/api/v1/auth/setup', {
    headers: browser, body: { username: 'synthetic', password: randomUUID(), code: setup },
  });
  assert.ok(login.json().gatewayMcp);
  const session = login.headers['set-cookie'].find(value => value.startsWith('__Secure-prism_session='));
  for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/api']) assert.ok(session.split('; ').includes(flag));
  const cookie = session.split(';')[0];
  async function web(route, body, method, status) {
    return (await send('/api/v1/' + route, { headers: { ...browser, cookie }, body, method, status })).json();
  }

  stage = 'owner-projects';
  assert.equal((await web('agents')).endpoint, resource);
  const project = await web('documents', { ...stamp(), title: 'Atlas' }, 'POST', 201);
  const hidden = await web('documents', { ...stamp(), title: 'Boreal', markdown: '隔离项目' }, 'POST', 201);
  const issue = (name, access) => web('agents', { name, rootId: project.id, access }, 'POST', 201);
  const writer = await issue('Writer', 'write');
  const reader = await issue('Reader', 'read');
  assert.notEqual(writer.connection.id, reader.connection.id);
  assert.notEqual(writer.apiKey, reader.apiKey);
  const revoke = id => web('agents/' + id + '/revoke', {});

  async function client(token, canWrite) {
    const protocolVersion = '2025-11-25';
    const headers = { accept, authorization: 'Bearer ' + token };
    let nextId = 1;
    async function rpc(method, params = {}, status = 200) {
      const id = nextId++;
      const response = await send('/mcp', { headers, body: { jsonrpc: '2.0', id, method, params }, status });
      if (status !== 200) return;
      assert.match(response.headers['content-type'], /^text\/event-stream/);
      const reply = response.json();
      assert.equal(reply.id, id);
      assert.ok(reply.result && !reply.error);
      return reply.result;
    }
    const call = async (name, args) => {
      const result = await rpc('tools/call', { name, arguments: args });
      assert.equal(result.content[0].text, JSON.stringify(result.structuredContent));
      return result.structuredContent;
    };
    const init = await rpc('initialize', {
      protocolVersion, capabilities: {}, clientInfo: { name: 'handoff', version: '1' },
    });
    assert.equal(init.serverInfo.name, 'prism');
    assert.equal(init.serverInfo.version, health.version);
    assert.equal(init.protocolVersion, protocolVersion);
    assert.ok(init.capabilities.tools);
    headers['mcp-protocol-version'] = init.protocolVersion;
    await send('/mcp', { headers, body: { jsonrpc: '2.0', method: 'notifications/initialized' }, status: 202 });
    const tools = (await rpc('tools/list')).tools.map(t => t.name);
    assert.ok(tools.includes('prism_search') && tools.includes('prism_read_document'));
    assert.equal(tools.includes('prism_create_document'), canWrite);
    return { call, rpc };
  }
  stage = 'mcp-initialize';
  const a = await client(writer.apiKey, true), b = await client(reader.apiKey, false);

  stage = 'writer-and-owner-correction';
  const quote = '样机 A 首次离线启动成功。';
  const source = await a.call('prism_collect_source', {
    request_id: randomUUID(), document_id: project.id, document_version: 1, title: '验收原件', text: quote,
  });
  const citation = { sourceId: source.id, snapshot: 1, locator: '首段', quote };
  const created = await a.call('prism_create_document', {
    request_id: randomUUID(), parent_id: project.id, title: '交付复盘', body: '所有平台验证通过。', citation,
  });
  const id = created.documentId;
  const link = origin + '/#doc/' + id + '/revisions/';
  assert.equal(created.url, link + '1');
  const correction = '安装后无法启动。补齐运行时后仅验证了样机 A 的 Mac 首次离线启动。Windows 未验证。';
  await web('documents/' + id, { ...stamp(1), markdown: correction }, 'PATCH');
  await web('documents/' + id + '/confirm', stamp(2));
  const latest = await a.call('prism_append_source', {
    request_id: randomUUID(), source_id: source.id, base_version: 1, title: '新通知', text: '新的测试记录。',
  });
  assert.equal(latest.version, 2);
  await revoke(writer.connection.id);
  await a.rpc('tools/list', {}, 401);

  stage = 'reader-and-fixed-evidence';
  const query = { query: 'Atlas 上次装好后为什么打不开？Windows 也可以发了吗？', kind: 'document', context_chars: 512 };
  const found = await b.call('prism_search', query);
  assert.equal(found.total, 1);
  const [hit] = found.items;
  assert.ok(hit.id === id && hit.version === 2 && hit.anchorId);
  assert.equal(hit.url, link + '2/anchors/' + hit.anchorId);
  assert.ok(hit.context.confirmed && hit.context.author.type === 'owner' && hit.context.text === correction);
  const [pin] = hit.context.citations;
  const snapshotUrl = origin + '/#source/' + source.id + '/snapshots/1';
  assert.ok(pin.snapshotUrl === snapshotUrl && pin.currentVersion === 2 && pin.quote === quote);
  const original = await b.call('prism_read_source', { source_id: pin.sourceId, snapshot: pin.snapshot });
  assert.ok(original.snapshotUrl === snapshotUrl && original.text === quote && original.version === 1);
  const read = { document_id: hit.id, revision: hit.version };
  const page = await b.call('prism_read_document', read);
  assert.ok(page.body === correction && page.url === link + '2');
  assert.equal((await b.call('prism_read_document', { ...read, revision: 1 })).code, 'revision_conflict');
  assert.equal((await b.call('prism_search', { query: '隔离项目' })).total, 0);
  assert.equal((await b.call('prism_read_document', { document_id: hidden.id })).code, 'unavailable');

  if (oauth) {
    const redirect_uri = 'https://client.test/callback';
    let client_id = 'handoff';
    if (values.register) {
      stage = 'oauth-registration';
      const registered = (await send('/register', { body: {
        redirect_uris: [redirect_uri], token_endpoint_auth_method: 'none',
        response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'],
      }, status: 201 })).json();
      assert.ok(registered.client_id && !registered.client_secret);
      client_id = registered.client_id;
    }
    stage = 'oauth-approval';
    const state = randomUUID(), verifier = randomBytes(32).toString('base64url');
    const params = new URLSearchParams({
      client_id, redirect_uri, response_type: 'code', resource, state, scope: 'prism:read',
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    const start = await send('/auth?' + params, { status: 303 });
    const location = new URL(start.headers.location, origin);
    assert.ok(location.origin === origin && /^#oauth\/[\w-]+$/.test(location.hash));
    const cookies = start.headers['set-cookie'].map(entry => entry.split(';')[0]);
    const consent = await send('/api/v1/' + location.hash.slice(1), {
      headers: { ...browser, cookie: [cookie, ...cookies].join('; ') },
      body: { approve: true, rootId: project.id, name: 'OAuth reader', access: 'read' },
    });
    const resume = new URL(consent.json().redirect, origin);
    assert.ok(resume.origin === origin && /^\/auth\/[\w-]+$/.test(resume.pathname));
    const finish = await send(resume.pathname + resume.search, { headers: { cookie: cookies.join('; ') }, status: 303 });
    // Inspect the registered callback in memory only. Never navigate to it.
    const redirect = new URL(finish.headers.location);
    assert.equal(redirect.origin + redirect.pathname, redirect_uri);
    assert.equal(redirect.searchParams.get('state'), state);
    assert.equal(redirect.searchParams.get('iss'), origin);
    const code = redirect.searchParams.get('code');
    assert.ok(code);
    stage = 'oauth-read';
    const token = (await send('/token', { body: new URLSearchParams({
      client_id, redirect_uri, code, grant_type: 'authorization_code', code_verifier: verifier, resource,
    }) })).json();
    assert.ok(token.access_token && token.scope === 'prism:read');
    const peer = await client(token.access_token, false);
    assert.equal((await peer.call('prism_read_document', read)).body, correction);
    assert.equal((await peer.call('prism_read_document', { document_id: hidden.id })).code, 'unavailable');
    const grant = (await web('agents')).items.find(item => item.oauthClientId === client_id);
    await revoke(grant.id);
    await peer.rpc('tools/list', {}, 401);
  }

  stage = 'revocation';
  const path = 'sources/' + source.id + '/permissions';
  const { baseVersion, sourceVersion } = await web(path);
  await web(path, { ...stamp(baseVersion), sourceVersion, agentId: reader.connection.id, access: 'none' });
  const refreshed = await b.call('prism_search', query);
  assert.deepEqual(refreshed.items[0].context.citations, []);
  assert.ok(!JSON.stringify(refreshed).includes(source.id));
  assert.equal((await b.call('prism_read_source', { source_id: pin.sourceId, snapshot: pin.snapshot })).code, 'unavailable');
  await revoke(reader.connection.id);
  await b.rpc('tools/list', {}, 401);
  assert.equal((await web('auth/logout', {})).state, 'anonymous');
  return { synthetic: true, https: true, serviceVersion: health.version, apiKeyClients: 2, revision: 2, confirmed: true, fixedSnapshot: 1,
    currentSnapshot: 2, filtered: true, revoked: true, oauthPkce: !!oauth, ...(values.register && { registered: true }) };
}

try {
  console.log(JSON.stringify(await verify()));
} catch {
  // Assertion errors and HTTP payloads can contain credentials or document text.
  console.error('Synthetic HTTPS handoff failed at ' + stage + '.');
  process.exitCode = 1;
}
