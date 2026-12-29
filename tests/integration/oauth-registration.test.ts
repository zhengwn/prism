import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json, text } from 'node:stream/consumers';
import { expect, onTestFinished, test, vi } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { CloudClients } from '../../apps/server/src/oauth-registration.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { backupStorage, openMemoryStorage, openStorage, restoreStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { startHttpsGateway } from '../helpers/https.js';

const callback = 'https://agent.test/callback';
const registration = { redirect_uris: [callback], token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
const headers = { 'content-type': 'application/json' };

async function fixture() {
  const dir = mkdtempDisposableSync(join(tmpdir(), 'prism-dcr-'));
  const file = join(dir.path, 'data');
  const gateway = await startHttpsGateway('prism.test');
  const { request, origin } = gateway;
  const resource = origin + '/mcp';
  let storage = openStorage(file);
  const build = () => buildApp({ storage, gateway: gateway.gateway, gatewayMcp: true });
  let app = build();
  async function listen() { gateway.connect(await app.listen({ host: '127.0.0.1', port: 0 })); }
  async function close() { app.server.closeAllConnections(); await app.close(); }
  onTestFinished(async () => { await close(); await gateway.close(); dir.remove(); });
  await listen();
  async function restart(directory = file) {
    await close();
    storage = openStorage(directory);
    app = build();
    await listen();
  }
  const register = (data: object = registration) => request('/register', { headers, body: JSON.stringify(data) });
  async function issue() {
    const reply = await register();
    expect(reply.statusCode).toBe(201);
    expect(reply.headers['cache-control']).toContain('no-store');
    const client = await json(reply) as { client_id: string };
    expect(client).toMatchObject(registration);
    expect(client).not.toHaveProperty('client_secret');
    return client.client_id;
  }
  const verifier = randomBytes(32).toString('base64url');
  const start = (client_id: string, changes = {}) => request('/auth?' + new URLSearchParams({
    response_type: 'code', client_id, redirect_uri: callback, resource, state: randomUUID(),
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), ...changes,
  }));
  const token = (client_id: string, data: Record<string, string>) => request('/token', {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ resource, client_id, ...data }).toString(),
  });
  const mcp = (bearer: string) => request('/mcp', {
    headers: { ...headers, accept: 'application/json, text/event-stream', authorization: 'Bearer ' + bearer },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'prism_list_roots', arguments: {} } }),
  });
  return { get storage() { return storage; }, origin, request, register, issue, start, token, mcp, verifier, restart, file, dir };
}

test('registration is absent from local MCP and disabled gateways', async () => {
  const app = buildApp({ storage: openMemoryStorage(), localMcp: true, oauthRedirectUri: 'http://127.0.0.1:9999/callback' });
  onTestFinished(() => app.close());
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  expect(await (await fetch(origin + '/.well-known/oauth-authorization-server')).json()).not.toHaveProperty('registration_endpoint');
  expect((await fetch(origin + '/register', { method: 'POST', headers, body: JSON.stringify(registration) })).status).toBe(404);
  const dir = mkdtempDisposableSync(join(tmpdir(), 'prism-no-dcr-'));
  const disabled = buildApp({ storage: openStorage(dir.path), gateway: { origin: 'https://prism.test', matchesToken: () => true } });
  onTestFinished(async () => { await disabled.close(); dir.remove(); });
  await disabled.ready();
  expect(disabled.hasRoute({ method: 'POST', url: '/register' })).toBe(false);
  expect(disabled.hasRoute({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).toBe(false);
});

test('only canonical HTTPS callbacks on another host may be registered and registration is rate limited independently', async () => {
  const { register, origin, request } = await fixture();
  for (const uri of ['http://agent.test/cb', 'http://127.0.0.1:9090/cb', 'https://127.0.0.1/cb', 'https://localhost/cb',
    'https://*.agent.test/cb', 'https://user@agent.test/cb', callback + '?x', callback + '#x', origin + '/cb',
    'https://prism.test:9443/cb', 'https://agent.test:0/cb', 'https://agent.test/a/../cb']) {
    const response = await register({ redirect_uris: [callback, uri] });
    expect(response.statusCode).toBe(400);
    expect(await json(response)).toEqual({ error: 'invalid_redirect_uri' });
  }
  const limited = await register();
  expect(limited.statusCode).toBe(429);
  limited.resume();
  const discovery = await request('/.well-known/oauth-authorization-server');
  expect(discovery.statusCode).toBe(200);
  discovery.resume();
});

test('dynamic clients are public, cannot exceed their registered scope and do not create a grant before consent', async () => {
  const { register, start, storage, request, mcp, origin } = await fixture();
  for (const change of [{ token_endpoint_auth_method: 'client_secret_basic' }, { grant_types: ['client_credentials'] },
    { response_types: ['token'] }, { client_id: 'chosen' }, { scope: 'prism:write' }]) {
    const response = await register({ ...registration, ...change });
    expect(response.statusCode).toBe(400);
    expect(await json(response)).toEqual({ error: 'invalid_client_metadata' });
  }
  const bad = await request('/register?x=1', { headers, body: JSON.stringify(registration) });
  expect(bad.statusCode).toBe(400);
  bad.resume();
  const reply = await register({ ...registration, scope: 'prism:read', redirect_uris: [callback, callback + '2'] });
  const { client_id } = await json(reply) as { client_id: string };
  for (const change of [{ redirect_uri: callback + '3' }, { scope: 'prism:read prism:create' }, { resource: origin + '/other' }]) {
    const response = await start(client_id, change);
    expect(response.statusCode).toBe(400);
    expect(response.headers.location).toBeUndefined();
    response.resume();
  }
  const browser = await start(client_id, { redirect_uri: callback + '2' });
  expect(browser.statusCode).toBe(303);
  const path = '/api/v1/' + new URL(browser.headers.location!, origin).hash.slice(1);
  browser.resume();
  const anonymous = await request(path);
  expect(anonymous.statusCode).toBe(401);
  anonymous.resume();
  const unauthorized = await mcp(client_id);
  expect(unauthorized.statusCode).toBe(401);
  unauthorized.resume();
  expect(storage.oauth.registeredClients(0)).toEqual([]);
});

test('pending registrations have a bounded lifetime and do not consume durable token lookup slots', () => {
  const storage = openMemoryStorage();
  onTestFinished(() => storage.close());
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  onTestFinished(() => { clock.mockRestore(); });
  const namespaces = new Map<string, string>();
  const registry = new CloudClients('https://prism.test', namespaces, storage.oauth);
  const first = registry.register(registration);
  if (!('client_id' in first)) throw new Error('Registration failed');
  for (let i = 1; i < 256; i++) registry.register(registration);
  expect(registry.register(registration)).toEqual({ error: 'temporarily_unavailable' });
  expect(namespaces.size).toBe(0);
  clock.mockReturnValue(2_800_000);
  expect(registry.find(first.client_id)).toBeUndefined();
  expect(registry.register(registration)).toHaveProperty('client_id');
});

test('a failed document selection does not extend the pending registration or leave an orphan grant', async () => {
  const { origin, storage, start, request, issue, file } = await fixture();
  const auth = new OwnerAuth(storage.auth);
  const login = await auth.authenticate('setup', { username: 'test', password: randomUUID(), code: auth.issueCode('setup') });
  if (typeof login === 'string') throw new Error('Owner setup failed');
  const client = await issue();
  const interaction = await start(client);
  const path = '/api/v1/' + new URL(interaction.headers.location!, origin).hash.slice(1);
  const cookies = interaction.headers['set-cookie']!.map(part => part.split(';')[0]).join('; ');
  interaction.resume();
  const approval = await request(path, {
    headers: { ...headers, origin, 'x-prism-request': 'web', cookie: '__Secure-prism_session=' + login.token + '; ' + cookies },
    body: JSON.stringify({ approve: true, rootId: 'unavailable', access: 'read', name: 'agent.test' }),
  });
  expect(approval.statusCode).toBe(400);
  approval.resume();
  const db = new Database(join(file, 'prism.db'));
  try {
    expect(db.prepare('SELECT 1 FROM oauth_records').get()).toBeUndefined();
    expect(db.prepare('SELECT 1 FROM agent_connections').get()).toBeUndefined();
  } finally { db.close(); }
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000);
  try {
    const expired = await start(client);
    expect(expired.statusCode).toBe(400);
    expired.resume();
  } finally { clock.mockRestore(); }
});

test('an approved registration survives same-issuer restart and refresh, but never restore or revocation', async () => {
  const service = await fixture();
  const { origin, request, issue, start, verifier, token, mcp, restart } = service;
  const auth = new OwnerAuth(service.storage.auth);
  const login = await auth.authenticate('setup', { username: 'test', password: randomUUID(), code: auth.issueCode('setup') });
  if (typeof login === 'string') throw new Error('Owner setup failed');
  const owner = service.storage.auth.owner()!.id;
  const root = new Documents(service.storage.documents).write(owner, null, {
    requestId: randomUUID(), title: 'Atlas', baseVersion: 0,
  });
  const client = await issue();
  const pending = await issue();
  expect(pending).not.toBe(client);
  const interaction = await start(client);
  const path = '/api/v1/' + new URL(interaction.headers.location!, origin).hash.slice(1);
  const cookies = interaction.headers['set-cookie']!.map(part => part.split(';')[0]).join('; ');
  interaction.resume();
  const web = { ...headers, origin, 'x-prism-request': 'web', cookie: '__Secure-prism_session=' + login.token + '; ' + cookies };
  const details = await request(path, { headers: web });
  expect(await json(details)).toEqual({ dynamic: true, clientId: client, redirectUri: callback, maxAccess: 'read' });
  const approval = await request(path, { headers: web, body: JSON.stringify({
    approve: true, rootId: root.id, access: 'read', name: 'agent.test',
  }) });
  const { redirect } = await json(approval) as { redirect: string };
  const finish = await request(new URL(redirect, origin).pathname, { headers: { cookie: cookies } });
  const code = new URL(finish.headers.location!).searchParams.get('code');
  finish.resume();
  if (!code) throw new Error('Missing authorization code');
  const exchange = await token(client, { grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: callback });
  expect(exchange.statusCode).toBe(200);
  type Tokens = { access_token: string; refresh_token: string };
  const credentials = await json(exchange) as Tokens;
  const refresh = (value: string) => token(client, { grant_type: 'refresh_token', refresh_token: value });
  await restart();
  const lost = await start(pending);
  expect(lost.statusCode).toBe(400);
  lost.resume();
  expect(await text(await mcp(credentials.access_token))).toContain('Atlas');
  const rotated = await refresh(credentials.refresh_token);
  expect(rotated.statusCode).toBe(200);
  const current = await json(rotated) as Tokens;
  const copy = join(service.dir.path, 'copy');
  restoreStorage(backupStorage(service.file), copy);
  await restart(copy);
  expect(service.storage.oauth.registeredClients(0)).toEqual([]);
  const denied = await mcp(current.access_token);
  expect(denied.statusCode).toBe(401);
  denied.resume();
  await restart();
  expect(await text(await mcp(current.access_token))).toContain('Atlas');
  const agents = new Agents(service.storage.agents);
  agents.revoke(owner, agents.list(owner)[0]!.id);
  expect(service.storage.oauth.registeredClients(0)).toEqual([]);
  const revoked = await refresh(current.refresh_token);
  expect(revoked.statusCode).toBe(400);
  revoked.resume();
  await restart();
  const closed = await mcp(current.access_token);
  expect(closed.statusCode).toBe(401);
  closed.resume();
});
