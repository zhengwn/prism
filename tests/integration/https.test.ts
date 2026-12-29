import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import { get } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json, text } from 'node:stream/consumers';
import { TLSSocket } from 'node:tls';
import { expect, onTestFinished, test } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { OwnerAuth } from '../../packages/core/src/index.js';
import { openStorage } from '../../packages/database/src/index.js';
import { startHttpsGateway } from '../helpers/https.js';

const spoofed = {
  forwarded: 'for=192.0.2.1;proto=http', 'x-real-ip': '192.0.2.1', 'x-forwarded-for': '192.0.2.1',
  'x-forwarded-host': 'example.invalid', 'x-forwarded-proto': 'http', 'x-prism-proxy-token': 'forged',
};

async function fixture(handoff?: 'bearer' | 'oauth' | 'register') {
  const proxy = await startHttpsGateway(handoff ? 'prism.test' : '127.0.0.1');
  onTestFinished(() => proxy.close());
  const dir = mkdtempSync(join(tmpdir(), 'prism-https-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const storage = openStorage(dir);
  onTestFinished(() => storage.close());
  const app = buildApp({
    storage, gateway: proxy.gateway, gatewayMcp: true,
    ...(!handoff && { oauthRedirectUri: 'http://127.0.0.1:8999/callback' }),
    ...(handoff === 'oauth' && { oauthClients: [{ clientId: 'handoff', redirectUri: 'https://client.test/callback' }] }),
  });
  onTestFinished(async () => {
    app.server.closeAllConnections();
    await app.close();
  });
  async function listen() {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    proxy.connect(address);
    return address;
  }
  return { app, proxy, storage, listen, dir };
}

test.each(['bearer', 'oauth', 'register'] as const)('the synthetic handoff CLI completes over loopback TLS (%s)',
  { timeout: 15_000 }, async mode => {
    const { proxy, storage, listen, dir } = await fixture(mode);
    await listen();
    const cert = join(dir, 'test.pem');
    writeFileSync(cert, proxy.ca);
    const setup = new OwnerAuth(storage.auth).issueCode('setup');
    if (!setup) throw new Error('Missing synthetic setup code');
    const child = spawn(process.execPath, [
      'scripts/verify-handoff.mjs', '--synthetic', proxy.origin, cert, ...(mode === 'bearer' ? [] : ['--' + mode]),
    ], { env: {}, timeout: 12_000 });
    child.stdin.end(setup);
    const [[code], stdout, stderr] = await Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)]);
    expect((stdout + stderr).includes(setup)).toBe(false);
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      synthetic: true, https: true, apiKeyClients: 2, confirmed: true, revision: 2,
      fixedSnapshot: 1, currentSnapshot: 2, filtered: true, revoked: true, oauthPkce: mode !== 'bearer',
      ...(mode === 'register' && { registered: true }),
    });
  });

function sessionCookie(response: IncomingMessage, cleared = false) {
  const header = response.headers['set-cookie']?.find(value => value.startsWith('__Secure-prism_session='));
  if (!header) throw new Error('Missing HTTPS session cookie');
  const [cookie, ...attributes] = header.split('; ');
  expect(attributes).toEqual(expect.arrayContaining(['Path=/api', 'HttpOnly', 'Secure', 'SameSite=Strict']));
  expect(attributes.some(value => value.startsWith('Domain='))).toBe(false);
  expect(attributes.includes('Max-Age=0')).toBe(cleared);
  expect(cookie === '__Secure-prism_session=').toBe(cleared);
  return cookie!;
}

test('TLS terminates on the trusted gateway and forwarded identity only comes from the proxy', async () => {
  const { app, listen, proxy } = await fixture();
  app.get('/peer', async request => ({ ip: request.ip, host: request.host, protocol: request.protocol }));
  const direct = await listen();
  const host = new URL(proxy.origin).host;
  const denied = await fetch(direct + '/health', { headers: spoofed });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toEqual({ error: 'forbidden' });
  await expect(new Promise<void>((resolve, reject) => {
    get(proxy.origin + '/health', { ca: [], agent: false }, response => {
      response.resume();
      resolve();
    }).on('error', reject);
  })).rejects.toMatchObject({ code: 'DEPTH_ZERO_SELF_SIGNED_CERT' });

  const peer = await proxy.request('/peer', { headers: spoofed });
  expect(peer.socket instanceof TLSSocket && peer.socket.authorized).toBe(true);
  expect(await json(peer)).toEqual({ ip: '127.0.0.1', host, protocol: 'https' });
  // Keep the certificate hostname valid and vary the HTTP authority only.
  const badHost = await proxy.request('/health', { headers: { host: '127.0.0.1:1' } });
  expect(badHost.statusCode).toBe(403);
  badHost.resume();

  // Changing a caller-supplied address does not reset the Web login budget.
  for (let i = 0; i < 6; i++) {
    const result = await proxy.request('/api/v1/auth/login', {
      headers: {
        origin: proxy.origin, 'x-prism-request': 'web', 'content-type': 'application/json',
        'x-forwarded-for': '192.0.2.' + (i + 1),
      }, body: '{}',
    });
    expect(result.statusCode).toBe(i < 5 ? 400 : 429);
    result.resume();
  }
});

test('Web, OAuth discovery and MCP use the HTTPS origin with isolated credentials', async () => {
  const { listen, proxy, storage } = await fixture();
  const direct = await listen();
  const { request, origin } = proxy;
  const post = (path: string, data: object, headers: OutgoingHttpHeaders = {}) => request(path, {
    headers: { origin, 'x-prism-request': 'web', 'content-type': 'application/json', ...headers },
    body: JSON.stringify(data),
  });
  const setup = {
    username: 'owner', password: randomUUID(), code: new OwnerAuth(storage.auth).issueCode('setup'),
  };
  const badOrigin = await post('/api/v1/auth/setup', setup, { origin: direct });
  expect(badOrigin.statusCode).toBe(403);
  badOrigin.resume();
  const signIn = await post('/api/v1/auth/setup', setup, spoofed);
  expect(signIn.statusCode).toBe(200);
  const cookie = sessionCookie(signIn);
  expect(await json(signIn)).toMatchObject({ state: 'authenticated', gatewayMcp: true });
  const directory = await request('/api/v1/agents', { headers: { cookie } });
  expect(await json(directory)).toEqual({ endpoint: origin + '/mcp', items: [] });

  const created = await post('/api/v1/documents', {
    title: '验收', markdown: '仅测试机 A', requestId: randomUUID(), baseVersion: 0,
  }, { cookie });
  expect(created.statusCode).toBe(201);
  const { id } = await json(created) as { id: string };
  const issued = await post('/api/v1/agents', { rootId: id, name: 'Reviewer' }, { cookie });
  expect(issued.statusCode).toBe(201);
  const { apiKey } = await json(issued) as { apiKey: string };
  const call = (headers: OutgoingHttpHeaders) => request('/mcp', {
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'prism_read_document', arguments: { document_id: id },
    } }),
  });
  const unauthenticated = await call({ cookie });
  const metadata = '/.well-known/oauth-protected-resource/mcp';
  expect(unauthenticated.statusCode).toBe(401);
  expect(unauthenticated.headers['www-authenticate']).toContain('resource_metadata="' + origin + metadata + '"');
  unauthenticated.resume();
  expect(await json(await request(metadata))).toMatchObject({
    resource: origin + '/mcp', authorization_servers: [origin],
  });
  expect(await json(await request('/.well-known/oauth-authorization-server'))).toMatchObject({
    issuer: origin, authorization_endpoint: origin + '/auth', token_endpoint: origin + '/token',
    revocation_endpoint: origin + '/token/revocation',
  });

  const authorization = 'Bearer ' + apiKey;
  const blocked = await call({ origin: direct, authorization });
  expect(blocked.statusCode).toBe(403);
  blocked.resume();
  const read = await call({ authorization, origin, ...spoofed });
  expect(read.statusCode).toBe(200);
  expect(read.headers['content-type']).toContain('text/event-stream');
  expect(read.headers['cache-control']).toContain('no-store');
  expect(read.headers['cache-control']).toContain('no-transform');
  const body = await text(read);
  expect(body.includes(apiKey)).toBe(false);
  const frame = body.match(/^data: (.+)$/m)?.[1];
  if (!frame) throw new Error('Missing MCP event');
  expect(JSON.parse(frame)).toMatchObject({ result: { structuredContent: { documentId: id, body: '仅测试机 A' } } });

  const logout = await post('/api/v1/auth/logout', {}, { cookie });
  sessionCookie(logout, true);
  expect(await json(logout)).toEqual({ state: 'anonymous' });
  const expired = await request('/api/v1/agents', { headers: { cookie } });
  expect(expired.statusCode).toBe(401);
  expired.resume();
});

test('an SSE frame is readable before the upstream writes the next frame or closes', async () => {
  const { app, proxy, listen } = await fixture();
  let release!: () => void;
  const received = new Promise<void>(resolve => { release = resolve; });
  const first = 'data: first\n\n';
  const second = 'data: second\n\n';
  app.get('/frames', async (_request, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream' });
    reply.raw.write(first);
    await received;
    reply.raw.end(second);
  });
  await listen();
  try {
    const response = await proxy.request('/frames');
    expect(response.statusCode).toBe(200);
    let body = '';
    for await (const chunk of response.setEncoding('utf8')) {
      body += chunk;
      if (body === first) release();
    }
    expect(body).toBe(first + second);
  } finally {
    release();
  }
});

test('separate HTTPS clients keep two datasets isolated through discovery, review, handoff and revocation', async () => {
  const { listen, proxy, storage } = await fixture();
  await listen();
  const { request, origin } = proxy;
  const headers = { origin, 'x-prism-request': 'web', 'content-type': 'application/json' };
  const start = await request('/api/v1/auth/setup', { headers, body: JSON.stringify({
    username: 'owner', password: randomUUID(), code: new OwnerAuth(storage.auth).issueCode('setup'),
  }) });
  const cookie = sessionCookie(start);
  await json(start);
  async function web<T>(path: string, input?: object, method?: string) {
    const response = await request('/api/v1/' + path, {
      headers: { ...headers, cookie }, ...(input && { body: JSON.stringify(input) }), ...(method && { method }),
    });
    expect([200, 201]).toContain(response.statusCode);
    return await json(response) as T;
  }
  const document = (title: string) => web<{ id: string }>('documents', { title, requestId: randomUUID(), baseVersion: 0 });
  const atlas = await document('Atlas');
  const boreal = await document('Boreal');
  async function client(rootId: string, name: string, access: string) {
    const issued = await web<{ connection: { id: string }; apiKey: string }>('agents', { rootId, name, access });
    const send = (tool: string, args: object) => request('/mcp', {
      headers: { authorization: 'Bearer ' + issued.apiKey, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name: tool, arguments: args } }),
    });
    async function call<T>(tool: string, args: object) {
      const response = await send(tool, args);
      expect(response.statusCode).toBe(200);
      const reply = await text(response);
      expect(reply.includes(issued.apiKey)).toBe(false);
      const frame = reply.match(/^data: (.+)$/m)?.[1];
      if (!frame) throw new Error('Missing tool result.');
      return JSON.parse(frame).result.structuredContent as T;
    }
    return { call, id: issued.connection.id, send };
  }
  const a = await client(atlas.id, 'A', 'create');
  const b = await client(atlas.id, 'B', 'read');
  const d = await client(atlas.id, 'D', 'suggest');
  const isolated = await client(boreal.id, 'B', 'read');
  await web('skills', { name: '复盘', description: 'Prism', body: '先查重，核对并回读。',
    action: 'publish', baseVersion: 0, requestId: randomUUID(), agentIds: [a.id, b.id] });
  expect(await a.call('prism_list_skills', {})).toMatchObject({ items: [{ version: 1 }] });
  expect(await isolated.call('prism_list_skills', {})).toMatchObject({ items: [] });
  const query = { query: '启动失败' };
  expect(await a.call('prism_search', query)).toMatchObject({ total: 0 });
  const input = { parent_id: atlas.id, title: '启动失败', request_id: randomUUID(), body: '首次启动验证。' };
  const result = await a.call<{ documentId: string }>('prism_create_document', input);
  expect(await a.call('prism_create_document', input)).toEqual(result);
  const id = result.documentId;
  expect(result).toMatchObject({ url: origin + '/#doc/' + id + '/revisions/1' });
  await web('documents/' + id, { requestId: randomUUID(), baseVersion: 1, markdown: '仅测试机 A。Windows 未验证。' }, 'PATCH');
  await web('documents/' + id + '/confirm', { requestId: randomUUID(), baseVersion: 2 });
  expect(await b.call('prism_search', query)).toMatchObject({ total: 1, items: [{ id, version: 2 }] });
  expect(await b.call('prism_read_document', { document_id: id, revision: 1 })).toEqual({
    code: 'revision_conflict', documentId: id, currentRevision: 2,
  });
  expect(await b.call('prism_read_document', { document_id: id, revision: 2 })).toMatchObject({
    revision: 2, confirmed: true, body: '仅测试机 A。Windows 未验证。', url: origin + '/#doc/' + id + '/revisions/2',
  });
  expect(await isolated.call('prism_search', query)).toMatchObject({ total: 0 });
  expect(await isolated.call('prism_read_document', { document_id: id })).toEqual({ code: 'unavailable' });
  const review = await d.call<{ submissionId: string }>('prism_suggest_document', {
    request_id: randomUUID(), document_id: id, base_revision: 2, proposal: { kind: 'child', title: '候选补充', body: '需要复验。' },
  });
  expect(await b.call('prism_search', { query: '候选补充' })).toMatchObject({ total: 0 });
  await web('proposals/' + review.submissionId, { requestId: randomUUID(), baseVersion: 2, decision: 'accept' });
  expect(await b.call('prism_search', { query: '候选补充' })).toMatchObject({ total: 1 });
  expect(await isolated.call('prism_search', { query: '候选补充' })).toMatchObject({ total: 0 });
  await web('agents/' + a.id + '/revoke', {});
  const refused = await a.send('prism_create_document', input);
  expect(refused.statusCode).toBe(401);
  refused.resume();
  expect(await b.call('prism_search', query)).toMatchObject({ total: 1 });
});
