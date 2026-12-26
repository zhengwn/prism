import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';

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
  return { directory, gateway, marker, checkRedaction };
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

test('incomplete gateway configuration and container MCP fail before listening', { timeout: 20_000 }, async () => {
  const { directory, gateway, marker, checkRedaction } = fixture();
  const invalid: [Record<string, string>, string][] = [
    [{ PRISM_GATEWAY_MCP: '1' }, 'gateway configuration'],
    [{ PRISM_HTTPS_ORIGIN: httpsOrigin }, 'PRISM_PROXY_SECRET_FILE'],
    [{ PRISM_PROXY_SECRET_FILE: gateway.PRISM_PROXY_SECRET_FILE }, 'PRISM_HTTPS_ORIGIN'],
    [{ PRISM_OAUTH_REDIRECT_URI: callback }, 'explicit MCP'],
    [{ PRISM_OAUTH_CLIENTS: '[' + marker }, 'PRISM_OAUTH_CLIENTS'],
    [{ PRISM_SERVER_CONTAINER: '1', PRISM_LOCAL_MCP: '1' }, 'loopback-only'],
    [{ PRISM_SERVER_CONTAINER: '1', PRISM_GATEWAY_MCP: '1', ...gateway }, 'loopback-only'],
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
  }
});
