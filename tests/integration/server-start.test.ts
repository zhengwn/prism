import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { json } from 'node:stream/consumers';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { MaintenanceStatus } from '../../packages/contracts/src/index.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/src/index.js';
import { backupStorage, openStorage, rehearseBackup } from '../../packages/database/src/index.js';

const entry = resolve('apps/server/dist/main.js');
const resourceMetadata = '/.well-known/oauth-protected-resource/mcp';
const issuerMetadata = '/.well-known/oauth-authorization-server';
const callback = 'http://127.0.0.1:33671/callback';
const httpsOrigin = 'https://prism.example.invalid';

function fixture() {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'prism-entry-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const marker = randomBytes(32).toString('hex');
  const proxyToken = randomBytes(32).toString('hex');
  const secretFile = join(directory, 'proxy.secret');
  writeFileSync(secretFile, proxyToken, { mode: 0o600 });
  mkdirSync(join(directory, 'assets'));
  writeFileSync(join(directory, 'assets', 'private.js'), marker);
  const gateway = { PRISM_HTTPS_ORIGIN: httpsOrigin, PRISM_PROXY_SECRET_FILE: secretFile };
  function checkRedaction(value: string) {
    // A failing assertion must not print credentials, host paths, or entire responses.
    expect([marker, proxyToken, directory].some(secret => value.includes(secret))).toBe(false);
  }
  return { directory, gateway, marker, proxyToken, checkRedaction };
}

async function unusedPort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  await new Promise<void>(done => server.close(() => done()));
  if (!address || typeof address === 'string') throw new Error('Expected a loopback address');
  return String(address.port);
}

async function run(
  { directory, checkRedaction }: ReturnType<typeof fixture>,
  config: Record<string, string>,
  check: (origin: string) => Promise<void>,
) {
  const port = await unusedPort();
  const origin = 'http://127.0.0.1:' + port;
  const child = spawn(process.execPath, [entry], {
    cwd: directory, env: { PRISM_SERVER_DATA_DIR: directory, PRISM_SERVER_PORT: port, ...config },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000);
  try {
    const started = await Promise.race([once(child.stdout, 'data').then(() => true), closed.then(() => false)]);
    expect(started).toBe(true);
    expect(existsSync(join(directory, 'prism.db'))).toBe(true);
    await check(origin);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const [code] = await closed;
    clearTimeout(timeout);
    checkRedaction(stdout + stderr);
    expect(code).toBe(0);
    expect(stdout.trim() === 'Prism listening on ' + origin).toBe(true);
  }
}

test('the persistent entry point defaults to loopback without MCP or data downloads', async () => {
  const local = fixture();
  await run(local, {}, async origin => {
    expect((await fetch(origin + '/health')).status).toBe(200);
    expect(await (await fetch(origin + '/api/v1/auth/session')).json()).toEqual({ state: 'setup' });
    const web = await fetch(origin + '/api/v1/auth/session', { headers: { 'x-prism-request': 'web' } });
    expect(await web.json()).toEqual({ state: 'setup', ownerSetup: 'source' });
    if (existsSync(resolve('apps/web/dist/index.html'))) expect((await fetch(origin + '/')).status).toBe(200);
    for (const path of [resourceMetadata, issuerMetadata, '/mcp', '/api/v1/agents',
      '/assets/private.js', '/proxy.secret', '/prism.db', '/prism.db-wal']) {
      const response = await fetch(origin + path, { redirect: 'manual' });
      expect(response.status).toBe(404);
      local.checkRedaction(await response.text());
    }
    expect((await fetch(origin + '/mcp', { method: 'POST' })).status).toBe(404);
  });
});

test('the persistent service runs maintenance for its owner and resumes the schedule after a clean restart',
  { timeout: 25_000 }, async () => {
    const top = fixture();
    const archive = join(top.directory, 'automatic');
    const local = { ...top, directory: join(top.directory, 'live') };
    const storage = openStorage(local.directory);
    const setup = async () => {
      const auth = new OwnerAuth(storage.auth);
      const result = await auth.authenticate('setup', {
        username: 'tester', password: randomBytes(32).toString('hex'), code: auth.issueCode('setup'),
      });
      if (typeof result === 'string') throw new Error('Owner setup failed.');
      const owner = storage.auth.owner()!.id;
      const docs = new Documents(storage.documents);
      const content = Buffer.from(top.marker);
      const upload = docs.attachments.upload(owner, { id: 'sample', size: content.length, offset: 0, name: 'sample.dat' }, content);
      const page = docs.write(owner, null, { requestId: 'create', baseVersion: 0, title: top.marker, uploadIds: [upload.id] });
      const { apiKey } = new Agents(storage.agents).create(owner, { rootId: page.id, access: 'write', name: 'Writer' });
      return { owner, id: page.id, bytes: content.length, apiKey, token: result.token };
    };
    const { id, bytes, owner, apiKey, token } = await setup().finally(() => storage.close());
    const config = { PRISM_LOCAL_MCP: '1', PRISM_BACKUP_DIR: archive, PRISM_MIN_FREE_BYTES: '0' };
    const checkRedaction = (text: string) => {
      top.checkRedaction(text);
      expect(text.includes(apiKey) || text.includes(token)).toBe(false);
    };
    const result = { schema: 16, files: 1, bytes };
    let first: MaintenanceStatus | undefined;
    for (const restart of [false, true]) {
      await run({ ...local, checkRedaction }, config, async origin => {
        const health = await fetch(origin + '/health');
        const body = await health.text();
        checkRedaction(body);
        expect(JSON.parse(body)).toEqual({ service: 'prism', version: expect.any(String), status: 'ok' });
        const path = origin + '/api/v1/maintenance';
        for (const headers of [new Headers(), new Headers({ authorization: 'Bearer ' + apiKey })]) {
          const response = await fetch(path, { headers });
          expect(response.status).toBe(401);
          checkRedaction(await response.text());
        }
        const status = await vi.waitFor(async () => {
          const response = await fetch(path, { headers: { cookie: 'prism_session=' + token } });
          expect(response.status).toBe(200);
          expect(response.headers.get('cache-control')).toContain('no-store');
          const text = await response.text();
          checkRedaction(text);
          const current = JSON.parse(text) as MaintenanceStatus;
          expect(current.state).toBe('idle');
          expect(current.latest).toMatchObject(result);
          return current;
        }, { interval: 50, timeout: 6_000 });
        expect(status.inspection).toEqual(result);
        expect(status.retention).toMatchObject({ count: 1, prune: false, excess: 0, invalid: 0 });
        expect(status.disk.minimum).toBe(0);
        for (const job of [status.check, status.backup]) {
          expect(job.error).toBeNull();
          expect(job.lastSuccess).toBeGreaterThan(0);
          expect(job.nextAt).toBeGreaterThan(job.lastSuccess!);
        }
        if (!restart) first = status;
        else expect(status).toMatchObject({ latest: first!.latest, check: first!.check, backup: first!.backup });
      });
      expect(readdirSync(archive)).toEqual([first!.latest!.name]);
    }
    const reopened = openStorage(local.directory, { create: false });
    try {
      expect(new Documents(reopened.documents).read(owner, id).title === top.marker).toBe(true);
      expect(new Agents(reopened.agents).authenticate(apiKey).authorize().owner).toBe(owner);
      expect(new OwnerAuth(reopened.auth).current(token)?.id).toBe(owner);
      expect(rehearseBackup(backupStorage(local.directory))).toEqual(result);
      expect(rehearseBackup(join(archive, first!.latest!.name))).toEqual(result);
    } finally {
      reopened.close();
    }
  });

test('opt-in local OAuth discovery and malformed requests keep credentials out of errors and process logs', async () => {
  const local = fixture();
  const { marker } = local;
  await run(local, { PRISM_LOCAL_MCP: '1', PRISM_OAUTH_REDIRECT_URI: callback }, async origin => {
    const resource = origin + '/mcp';
    expect(await (await fetch(origin + resourceMetadata)).json()).toMatchObject({
      resource, authorization_servers: [origin],
    });
    expect(await (await fetch(origin + issuerMetadata)).json()).toMatchObject({
      issuer: origin, authorization_endpoint: origin + '/auth', token_endpoint: origin + '/token',
    });
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + marker };
    async function rejected(path: string, status: number, options: RequestInit) {
      const response = await fetch(origin + path, { method: 'POST', redirect: 'manual', ...options });
      expect(response.status).toBe(status);
      local.checkRedaction(JSON.stringify([...response.headers]) + await response.text());
    }
    await rejected('/mcp', 401, { headers, body: '{}' });
    await rejected('/mcp?access_token=' + marker, 400, { headers, body: '{}' });
    await rejected('/mcp', 400, { headers, body: '{"method":"' + marker + '",' });
    const body = new URLSearchParams({ client_id: 'prism-local', grant_type: 'refresh_token', refresh_token: marker });
    body.append('refresh_token', marker);
    await rejected('/token', 400, { body });
    expect((await fetch(origin + '/health')).status).toBe(200);
  });
});

test('HTTPS gateway mode refuses direct requests even to health and OAuth metadata', async () => {
  const local = fixture();
  await run(local, {
    ...local.gateway, PRISM_GATEWAY_MCP: '1', PRISM_OAUTH_REDIRECT_URI: callback,
  }, async origin => {
    for (const path of ['/health', resourceMetadata, '/mcp']) {
      const response = await fetch(origin + path);
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'forbidden' });
    }
  });
});

const containerGateway = { PRISM_SERVER_CONTAINER: '1', PRISM_CONTAINER_GATEWAY: '1' };

test.each([
  ['web', 'installer'], ['bearer', 'installer'], ['oauth', 'installer'], ['web', 'compose'], ['web', 'ubuntu'],
])('the opt-in container gateway listens only on loopback (%s, %s)', async (mode, ownerSetup) => {
  const local = fixture();
  const config = {
    ...containerGateway, ...local.gateway,
    ...(ownerSetup === 'installer' && { PRISM_DOCKER_INSTALLER: '1' }),
    ...(ownerSetup === 'ubuntu' && { PRISM_UBUNTU_INSTALLER: '1' }),
    ...(mode !== 'web' && { PRISM_GATEWAY_MCP: '1' }),
    ...(mode === 'oauth' && { PRISM_OAUTH_CLIENTS: JSON.stringify([
      { clientId: 'reader', redirectUri: 'https://reader.example.invalid/callback' },
    ]) }),
  };
  await run(local, config, async origin => {
    for (const path of ['/health', '/api/v1/auth/session', '/mcp', issuerMetadata]) {
      expect((await fetch(origin + path)).status).toBe(403);
    }
    const headers = {
      host: new URL(httpsOrigin).host, 'x-forwarded-proto': 'https',
      'x-forwarded-for': '127.0.0.1', 'x-prism-proxy-token': local.proxyToken,
    };
    async function request(path: string, statusCode: number, extra: Record<string, string> = {}) {
      const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
        get(origin + path, { headers: { ...headers, ...extra }, agent: false }, resolve).on('error', reject);
      });
      expect(response.statusCode).toBe(statusCode);
      const result: unknown = await json(response);
      local.checkRedaction(JSON.stringify([response.headers, result]));
      return result;
    }
    expect(await request('/health', 200)).toMatchObject({ service: 'prism', status: 'ok' });
    expect(await request('/api/v1/auth/session', 200)).toEqual({ state: 'setup' });
    expect(await request('/api/v1/auth/session', 200, { 'x-prism-request': 'web' }))
      .toEqual({ state: 'setup', ownerSetup });
    await request('/mcp', mode === 'web' ? 404 : 401);
    const metadata = await request(issuerMetadata, mode === 'web' ? 404 : 200);
    if (mode !== 'web') expect(metadata).toMatchObject({
      issuer: httpsOrigin, token_endpoint: httpsOrigin + '/token', registration_endpoint: httpsOrigin + '/register',
    });

    const probe = (extra: Record<string, string>, status: number) => {
      const processResult = spawnSync(process.execPath, [resolve('apps/server/dist/gateway-health.js')], {
        env: { ...config, PRISM_SERVER_PORT: new URL(origin).port, ...extra }, encoding: 'utf8', timeout: 5000,
      });
      expect(processResult.status).toBe(status);
      expect((processResult.stdout + processResult.stderr).length).toBe(0);
    };
    probe({}, 0);
    if (mode === 'web') {
      probe({ PRISM_HTTPS_ORIGIN: 'https://changed.example.invalid' }, 1);
      probe({ PRISM_PROXY_SECRET_FILE: fixture().gateway.PRISM_PROXY_SECRET_FILE }, 1);
      probe({ PRISM_PROXY_SECRET_FILE: join(local.directory, 'missing') }, 1);
    }
  });
});

test('incompatible access settings fail before opening the database or listening', { timeout: 30_000 }, async () => {
  const { directory, gateway, marker, checkRedaction } = fixture();
  const invalid: [Record<string, string>, string][] = [
    [{ PRISM_GATEWAY_MCP: '1' }, 'gateway configuration'],
    [{ PRISM_HTTPS_ORIGIN: httpsOrigin }, 'PRISM_PROXY_SECRET_FILE'],
    [{ PRISM_PROXY_SECRET_FILE: gateway.PRISM_PROXY_SECRET_FILE }, 'PRISM_HTTPS_ORIGIN'],
    [{ PRISM_OAUTH_REDIRECT_URI: callback }, 'explicit MCP'],
    [{ PRISM_OAUTH_CLIENTS: '[' + marker }, 'PRISM_OAUTH_CLIENTS'],
    [{ PRISM_SERVER_CONTAINER: '1', PRISM_LOCAL_MCP: '1' }, 'loopback-only'],
    [{ PRISM_SERVER_CONTAINER: '1', PRISM_GATEWAY_MCP: '1', ...gateway }, 'loopback-only'],
    [{ PRISM_SERVER_CONTAINER: '1', ...gateway }, 'loopback-only'],
    [{ PRISM_CONTAINER_GATEWAY: '1', ...gateway }, 'PRISM_CONTAINER_GATEWAY'],
    [{ PRISM_CONTAINER_WEB_PORT: '18788' }, 'PRISM_CONTAINER_WEB_PORT'],
    [{ PRISM_SERVER_CONTAINER: '1', PRISM_CONTAINER_WEB_PORT: '0' }, 'PRISM_CONTAINER_WEB_PORT'],
    [{ PRISM_SERVER_CONTAINER: '1', PRISM_CONTAINER_WEB_PORT: '65536' }, 'PRISM_CONTAINER_WEB_PORT'],
    [{ ...containerGateway, ...gateway, PRISM_CONTAINER_WEB_PORT: '18788' }, 'PRISM_CONTAINER_WEB_PORT'],
    [{ PRISM_SERVER_CONTAINER: '1', PRISM_CONTAINER_GATEWAY: 'true' }, 'PRISM_CONTAINER_GATEWAY'],
    [containerGateway, 'PRISM_CONTAINER_GATEWAY'],
    [{ ...containerGateway, ...gateway, PRISM_GATEWAY_MCP: 'true' }, 'PRISM_GATEWAY_MCP'],
    [{ ...containerGateway, ...gateway, PRISM_LOCAL_MCP: '1' }, 'loopback-only'],
    [{ ...containerGateway, ...gateway, PRISM_OAUTH_REDIRECT_URI: callback }, 'explicit MCP'],
    [{ ...containerGateway, ...gateway, PRISM_GATEWAY_MCP: '1', PRISM_OAUTH_CLIENTS: '[]' }, 'Register between'],
  ];
  for (const [config, expected] of invalid) {
    const result = spawnSync(process.execPath, [entry], {
      cwd: directory, encoding: 'utf8', timeout: 3000,
      env: { PRISM_SERVER_DATA_DIR: directory, PRISM_SERVER_PORT: await unusedPort(), ...config },
    });
    checkRedaction(result.stdout + result.stderr);
    expect(result.status).toBe(1);
    expect(result.stdout.length).toBe(0);
    expect(result.stderr.includes(expected)).toBe(true);
    expect(existsSync(join(directory, 'prism.db'))).toBe(false);
  }
});
