import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { gatewayFromEnv, registerGateway } from '../../apps/server/src/gateway.js';

// Fastify is a server dependency, not a dependency of the repository root.
const Fastify = createRequire(new URL('../../apps/server/package.json', import.meta.url))('fastify') as
  (options: { trustProxy: string }) => Parameters<typeof registerGateway>[0];
const host = '127.0.0.1:9443';
const origin = 'https://' + host;
const forbidden = { error: 'forbidden' };
const invalid = /^Invalid PRISM_HTTPS_ORIGIN or PRISM_PROXY_SECRET_FILE\.$/;

function secretFile() {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'prism-gateway-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'secret');
  const token = randomBytes(32).toString('hex');
  writeFileSync(file, token, { mode: 0o600 });
  return { dir, file, token, env: { PRISM_HTTPS_ORIGIN: origin, PRISM_PROXY_SECRET_FILE: file } };
}

test('the gateway is off only when both settings are absent and accepts canonical HTTPS origins', () => {
  const { env, file, token } = secretFile();
  expect(gatewayFromEnv({})).toBeUndefined();
  expect(() => gatewayFromEnv({ PRISM_HTTPS_ORIGIN: origin })).toThrow(invalid);
  expect(() => gatewayFromEnv({ PRISM_PROXY_SECRET_FILE: file })).toThrow(invalid);
  for (const bad of ['', 'http://' + host, origin + '/', origin + '/path', origin + '?x', origin + '#x',
    'https://secret@' + host, 'https://EXAMPLE.invalid', 'https://127.0.0.1:443', 'https://*.example.invalid',
    'https://127.0.0.1:0', 'not a URL']) {
    expect(() => gatewayFromEnv({ ...env, PRISM_HTTPS_ORIGIN: bad })).toThrow(invalid);
  }
  const config = gatewayFromEnv(env)!;
  expect(JSON.stringify(config)).toBe(JSON.stringify({ origin }));
  expect(config.matchesToken(token)).toBe(true);
  writeFileSync(file, token.toUpperCase() + '\n');
  chmodSync(file, 0o400);
  expect(gatewayFromEnv(env)!.matchesToken(token.toUpperCase())).toBe(true);
});

test('the secret file must be private, regular, canonical and contain exactly one hex token', () => {
  const { dir, file, token, env } = secretFile();
  const alias = join(dir, 'alias');
  const indirect = join(dir, 'indirect');
  symlinkSync(file, alias);
  symlinkSync(dir, indirect);
  for (const path of ['', 'secret', dir, alias, join(indirect, 'secret'), join(dir, 'missing')]) {
    expect(() => gatewayFromEnv({ ...env, PRISM_PROXY_SECRET_FILE: path })).toThrow(invalid);
  }
  for (const mode of [0o640, 0o604, 0o660]) {
    chmodSync(file, mode);
    expect(() => gatewayFromEnv(env)).toThrow(invalid);
  }
  chmodSync(file, 0o600);
  for (const data of ['', token.slice(1), token + ' ', token + '\n\n', 'x'.repeat(64), token.repeat(1024)]) {
    writeFileSync(file, data);
    expect(() => gatewayFromEnv(env)).toThrow(invalid);
  }
});

function fixture() {
  const { token, env } = secretFile();
  const app = Fastify({ trustProxy: '127.0.0.1' });
  onTestFinished(() => app.close());
  registerGateway(app, gatewayFromEnv(env)!);
  app.get('/health', async request => ({
    host: request.host, protocol: request.protocol, ip: request.ip,
    leaked: 'x-prism-proxy-token' in request.headers || request.raw.rawHeaders.includes(token)
      || Boolean(request.raw.headersDistinct?.['x-prism-proxy-token']),
  }));
  app.register(async nested => {
    nested.post('/api/private', async () => ({ ok: true }));
  });
  const headers = {
    host, 'x-prism-proxy-token': token, 'x-forwarded-proto': 'https', 'x-forwarded-for': '192.0.2.32',
  };
  return { app, headers };
}

test('validated IP and protocol reach handlers without any proxy credential', async () => {
  const { app, headers } = fixture();
  for (const ip of ['192.0.2.32', '2001:db8::23']) {
    const response = await app.inject({ url: '/health', headers: { ...headers, 'x-forwarded-for': ip } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ host, protocol: 'https', ip, leaked: false });
  }
  expect((await app.inject({ url: '/api/private', method: 'POST', headers })).statusCode).toBe(200);
});

test('all routes reject direct or ambiguous requests before parsing the body', async () => {
  const { app, headers } = fixture();
  async function denied(input: Record<string, string | string[]>, remoteAddress = '127.0.0.1') {
    const response = await app.inject({ url: '/health', headers: input, remoteAddress });
    expect(response.statusCode).toBe(403);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual(forbidden);
  }
  await denied(headers, '192.0.2.32');
  await denied(headers, '::1');
  for (const [name, value] of Object.entries(headers)) {
    const incomplete: Record<string, string> = { ...headers };
    delete incomplete[name];
    await denied(incomplete);
    await denied({ ...headers, [name]: [value, value] });
  }
  for (const override of [
    { host: 'localhost:9443' }, { host: '127.0.0.1:9444' }, { 'x-forwarded-proto': 'http' },
    { 'x-forwarded-proto': 'http, https' }, { 'x-prism-proxy-token': randomBytes(32).toString('hex') },
    { 'x-prism-proxy-token': 'short' }, { 'x-forwarded-host': host }, { 'x-forwarded-port': '9443' },
    { 'x-forwarded-extra': 'a' }, { forwarded: 'proto=https' }, { 'x-real-ip': '192.0.2.32' },
  ]) await denied({ ...headers, ...override });
  for (const ip of ['127.0.0.1, 192.0.2.1', '192.0.2.32:443', 'localhost', '::1%lo0', '[::1]', '']) {
    await denied({ ...headers, 'x-forwarded-for': ip });
  }
  for (const url of ['/api/private', '/unregistered']) {
    const response = await app.inject({
      method: 'POST', url, headers: { 'content-type': 'application/json' }, payload: '{',
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toEqual(forbidden);
  }
});

test('client registrations are explicit and cannot send gateway cookies to a callback on another port', async () => {
  const { registeredClients, oauthClientsFromEnv } = await import('../../apps/server/src/oauth-clients.js');
  const a = { clientId: 'one', redirectUri: 'https://client.invalid/api/auth/callback' };
  const b = { clientId: 'two', redirectUri: 'http://127.0.0.1:8080/callback' };
  const list = oauthClientsFromEnv({ PRISM_OAUTH_CLIENTS: JSON.stringify([a, b]) });
  expect(registeredClients(list, undefined, origin)?.get('two')).toBe(b.redirectUri);
  expect(() => oauthClientsFromEnv({ PRISM_OAUTH_CLIENTS: 'invalid' })).toThrow('JSON array');
  expect(() => registeredClients(list, b.redirectUri, origin)).toThrow();
  expect(() => registeredClients([b, b], undefined, origin)).toThrow();
  expect(() => registeredClients([a], undefined)).toThrow();
  for (const path of ['/api', '/auth', '/api/v1/callback', '/auth/callback']) {
    expect(() => registeredClients([{ ...a, redirectUri: 'https://127.0.0.1:9999' + path }], undefined, origin)).toThrow();
  }
});
