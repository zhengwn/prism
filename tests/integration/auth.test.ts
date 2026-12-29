import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createConnection } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from '../../packages/database/src/sqlite.js';
import { expect, onTestFinished, test, vi } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { isSession, type OwnerSetup } from '../../packages/contracts/src/index.js';
import { OwnerAuth, sessionLifetime } from '../../packages/core/src/index.js';
import { openStorage } from '../../packages/database/src/index.js';

const prefix = '/api/v1/auth/';
const headers = { host: '127.0.0.1:8787', origin: 'http://127.0.0.1:8787', 'x-prism-request': 'web' };
const username = '测试用户';
const password = randomBytes(24).toString('base64url');
const credentials = { username, password };

function instance(ownerSetup?: OwnerSetup) {
  const dir = mkdtempSync(join(tmpdir(), 'prism-auth-'));
  const storage = openStorage(dir);
  const auth = new OwnerAuth(storage.auth);
  const app = buildApp({ storage, ...(ownerSetup && { ownerSetup }) });
  // A test-only private route exercises the guard independently of the Web UI.
  app.get('/api/v1/private', async request => ({ ownerId: request.ownerId }));
  onTestFinished(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });
  const post = (action: string, payload: object, extra = {}) => app.inject({
    method: 'POST', url: prefix + action, headers: { ...headers, ...extra }, payload,
  });
  const get = (cookie = '', url = prefix + 'session') => app.inject({ url, headers: { ...headers, cookie } });
  const setup = () => post('setup', { ...credentials, code: auth.issueCode('setup') });
  return { app, auth, storage, dir, post, get, setup };
}

test.each(['source', 'compose', 'installer', 'ubuntu'] as const)('only signed-out Web forms see the %s command hint', async ownerSetup => {
  const { get, setup, post, app } = instance(ownerSetup);
  const bare = () => app.inject({ url: prefix + 'session', headers: { host: headers.host } });
  expect((await bare()).body).toBe('{"state":"setup"}');
  const initial = (await get()).json();
  expect(initial).toEqual({ state: 'setup', ownerSetup });
  expect(isSession(initial)).toBe(true);
  const created = await setup();
  expect(created.json()).not.toHaveProperty('ownerSetup');
  const cookie = 'prism_session=' + created.cookies[0]!.value;
  expect((await get(cookie)).json()).not.toHaveProperty('ownerSetup');
  expect((await post('logout', {}, { cookie })).json()).toEqual({ state: 'anonymous', ownerSetup });
  expect((await bare()).body).toBe('{"state":"anonymous"}');
});

test('command hints accept only deployment names and never appear on temporary or authenticated sessions', () => {
  expect(isSession({ state: 'setup', ownerSetup: 'unknown' })).toBe(false);
  expect(isSession({ state: 'anonymous', temporary: true, ownerSetup: 'ubuntu' })).toBe(false);
  expect(isSession({ state: 'setup', temporary: true, ownerSetup: 'installer' })).toBe(false);
  expect(isSession({ state: 'authenticated', username, remainingMs: 1000, ownerSetup: 'installer' })).toBe(false);
  expect(isSession({ state: 'authenticated', username, remainingMs: 1000, ownerSetup: 'compose' })).toBe(false);
});

test('the deployment code is required, replaced, single-use and scoped to one instance', async () => {
  const { auth, post, get, storage } = instance();
  expect((await get()).json()).toEqual({ state: 'setup' });
  expect(auth.issueCode('recover')).toBeUndefined();
  const first = auth.issueCode('setup');
  const code = auth.issueCode('setup');
  expect((await instance().post('setup', { ...credentials, code })).statusCode).toBe(401);
  expect((await post('setup', { ...credentials, code: first })).statusCode).toBe(401);
  expect((await post('setup', { ...credentials, password: 'short', code })).statusCode).toBe(400);
  const attempts = await Promise.all([1, 2].map(() => post('setup', { ...credentials, code, id: 'fake' })));
  expect(attempts.map(r => r.statusCode).sort()).toEqual([200, 401]);
  expect(storage.auth.owner()?.id).not.toBe('fake');
  expect(auth.issueCode('setup')).toBeUndefined();
  expect((await post('setup', { ...credentials, code })).statusCode).toBe(401);
  expect((await post('register', credentials)).statusCode).toBe(404);
  expect((await get()).json()).toEqual({ state: 'anonymous' });
});

test('the test account cannot be activated by a normal setup, recovery or login request', async () => {
  const { auth, post, get } = instance();
  const weak = { username: 'admin', password: 'admin', temporary: true };
  const code = auth.issueCode('setup');
  expect((await post('setup', { ...weak, code })).statusCode).toBe(400);
  expect((await get()).json()).toEqual({ state: 'setup' });
  expect((await post('setup', { username: 'admin', password, code })).statusCode).toBe(200);
  expect((await post('recover', { ...weak, code: auth.issueCode('recover') })).statusCode).toBe(400);
  expect((await post('login', weak)).statusCode).toBe(401);
  const login = await post('login', { username: 'admin', password });
  expect(login.statusCode).toBe(200);
  expect(login.json()).not.toHaveProperty('temporary');
  expect(login.cookies[0]?.name).toBe('prism_session');
});

test('the local launcher refuses production and container environments', () => {
  for (const guard of [{ NODE_ENV: 'production' }, { PRISM_SERVER_CONTAINER: '1' }]) {
    const result = spawnSync(process.execPath, ['scripts/dev-admin.mjs'], {
      env: { ...process.env, NODE_ENV: 'test', PRISM_DEV_PORT: '0', ...guard },
      encoding: 'utf8', timeout: 5000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('unavailable in production and containers');
  }
});

test('the local launcher closes a pending browser preconnection on shutdown', { timeout: 20_000 }, async () => {
  const child = spawn(process.execPath, ['scripts/dev-admin.mjs'], {
    env: { NODE_ENV: 'test', PRISM_DEV_PORT: '0' },
  });
  try {
    const [output] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
    const address = String(output).match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    if (!address) throw new Error('Missing loopback test address');
    const idle = createConnection({ host: '127.0.0.1', port: Number(new URL(address).port) });
    try {
      await once(idle, 'connect', { signal: AbortSignal.timeout(2000) });
      // Make sure the server has processed connections while the first
      // socket is still open without a request, as with browser preconnect.
      const response = await fetch(address + '/health', { signal: AbortSignal.timeout(2000) });
      expect(response.status).toBe(200);
      await response.text();
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(4000) });
      child.kill('SIGTERM');
      expect(await exited).toEqual([0, null]);
    } finally {
      idle.destroy();
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('credentials and codes stay out of responses and session secrets stay out of SQLite', async () => {
  const { dir, auth, post, get, storage, app } = instance();
  const code = auth.issueCode('setup')!;
  const db = new Database(join(dir, 'prism.db'), { readOnly: true });
  try {
    expect(db.prepare('SELECT digest FROM owner_code').get()?.digest).not.toBe(code);
    const response = await post('setup', { ...credentials, code });
    expect(response.json()).toEqual({ state: 'authenticated', username, remainingMs: sessionLifetime });
    const token = response.cookies[0]!.value;
    expect(response.cookies[0]).toMatchObject({ httpOnly: true, sameSite: 'Strict', path: '/api', maxAge: 43200 });
    expect(storage.auth.owner()?.credential).not.toContain(password);
    expect(db.prepare('SELECT digest FROM web_sessions').get()?.digest).not.toBe(token);
    const cookie = 'prism_session=' + token;
    expect((await get('', '/api/v1/private?ownerId=fake')).statusCode).toBe(401);
    const access = await get(cookie, '/api/v1/private?ownerId=fake');
    expect(access.json()).toEqual({ ownerId: storage.auth.owner()?.id });
    expect(access.headers['cache-control']).toBe('no-store');
    await app.close();
    const restarted = openStorage(dir);
    try {
      expect(new OwnerAuth(restarted.auth).status(token)).toMatchObject({ state: 'authenticated', username });
    } finally {
      restarted.close();
    }
  } finally {
    db.close();
  }
});

test('login rotates a session, logout revokes it and password recovery invalidates every device', async () => {
  const { setup, post, get, auth, storage } = instance();
  const ownerCookie = 'prism_session=' + (await setup()).cookies[0]!.value;
  const id = storage.auth.owner()?.id;
  const other = await post('login', credentials);
  const rotated = await post('login', credentials, { cookie: ownerCookie });
  expect((await get(ownerCookie)).json()).toEqual({ state: 'anonymous' });
  const cookie = 'prism_session=' + rotated.cookies[0]!.value;
  expect((await post('logout', {}, { cookie })).cookies[0]?.maxAge).toBe(0);
  expect((await get(cookie, '/api/v1/private')).statusCode).toBe(401);
  const code = auth.issueCode('recover');
  const password = randomBytes(20).toString('base64url');
  const reset = await post('recover', { username: 'fake', password, code });
  expect(reset.json()).toMatchObject({ state: 'authenticated', username });
  expect(storage.auth.owner()?.id).toBe(id);
  expect((await post('recover', { password, code })).statusCode).toBe(401);
  expect((await get('prism_session=' + other.cookies[0]!.value)).json()).toEqual({ state: 'anonymous' });
  expect((await post('login', credentials)).statusCode).toBe(401);
  expect((await post('login', { username, password })).statusCode).toBe(200);
});

test('server enforces the exact code and session deadlines', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  const { auth, post, setup, get } = instance();
  const code = auth.issueCode('setup');
  clock.mockReturnValue(now + 600_000);
  expect((await post('setup', { ...credentials, code })).statusCode).toBe(401);
  const cookie = 'prism_session=' + (await setup()).cookies[0]!.value;
  clock.mockReturnValue(now + 600_000 + sessionLifetime);
  expect((await get(cookie)).json()).toEqual({ state: 'anonymous' });
  expect((await get(cookie, '/api/v1/private')).statusCode).toBe(401);
});

test('failed recovery rolls back password, sessions and code consumption together', async () => {
  const { auth, storage, setup, post, get } = instance();
  const cookie = 'prism_session=' + (await setup()).cookies[0]!.value;
  const before = storage.auth.owner();
  const replacement = { password: randomBytes(24).toString('hex'), code: auth.issueCode('recover') };
  vi.spyOn(storage.auth, 'startSession').mockImplementationOnce(() => {
    throw new Error('synthetic failure containing private data');
  });
  const failure = await post('recover', replacement);
  expect(failure.statusCode).toBe(503);
  expect(failure.json()).toEqual({ error: 'unavailable' });
  expect(storage.auth.owner()).toEqual(before);
  expect((await get(cookie)).json().state).toBe('authenticated');
  expect((await post('recover', replacement)).statusCode).toBe(200);
  expect((await get(cookie)).json().state).toBe('anonymous');
});

test('rejects cross-origin, missing header, untrusted Host and malformed requests before changing state', async () => {
  const { post, app, setup, get } = instance();
  for (const extra of [{ origin: 'null' }, { origin: 'http://127.0.0.1:8788' },
    { 'x-prism-request': '' }, { 'sec-fetch-site': 'cross-site' },
    { host: 'example.test', origin: 'http://example.test' }]) {
    expect((await post('setup', credentials, extra)).statusCode).toBe(403);
  }
  const bad = await app.inject({ method: 'POST', url: prefix + 'login',
    headers: { ...headers, 'content-type': 'application/json' }, payload: password + '{' });
  expect(bad.statusCode).toBe(400);
  expect(bad.body).not.toContain(password);
  const cookie = 'prism_session=' + (await setup()).cookies[0]!.value;
  expect((await post('logout', {}, { cookie, origin: '' })).statusCode).toBe(403);
  expect((await get(cookie)).json().state).toBe('authenticated');
});

test('login failures are generic and limited by peer address, not forwarded headers', async () => {
  const { setup, post, get } = instance();
  await setup();
  for (let i = 0; i < 5; i++) {
    const response = await post('login', { username: i ? username : 'other', password: 'incorrect' },
      { 'x-forwarded-for': '192.0.2.' + i });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'denied' });
  }
  const limited = await post('login', credentials);
  expect(limited.statusCode).toBe(429);
  expect(limited.headers['retry-after']).toBeDefined();
  expect((await get()).statusCode).toBe(200);
  expect((await post('logout', {})).statusCode).toBe(200);
});
