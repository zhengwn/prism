import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { openStorage } from '../../packages/database/src/index.js';

const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };
function storage(ready = true) {
  const dir = mkdtempSync(join(tmpdir(), 'prism-server-'));
  const db = openStorage(dir);
  onTestFinished(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ...db, check: () => ready, close: vi.fn(db.close) };
}

test('publishes minimal uncached health and closes the storage once', async () => {
  const db = storage();
  const app = buildApp({ storage: db });
  try {
    const response = await app.inject('/health');
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ service: 'prism', status: 'ok', version });
  } finally {
    await app.close();
  }
  expect(db.close).toHaveBeenCalledTimes(1);
});

test('unavailable storage fails readiness', async () => {
  const app = buildApp({ storage: storage(false) });
  try {
    const response = await app.inject('/health');
    expect(response.statusCode).toBe(503);
    expect(response.json().status).toBe('unavailable');
  } finally {
    await app.close();
  }
});

test('only public build assets are reachable, MCP stays disabled', async () => {
  const webRoot = mkdtempSync(join(tmpdir(), 'prism-static-'));
  writeFileSync(join(webRoot, 'index.html'), 'Prism');
  writeFileSync(join(webRoot, 'prism.db'), 'not for download');
  const app = buildApp({ storage: storage(), webRoot });
  try {
    expect((await app.inject('/')).body).toBe('Prism');
    for (const path of ['/prism.db', '/.env', '/backups/snapshot.sqlite', '/mcp', '/api/v1/agents']) {
      expect((await app.inject(path)).statusCode).toBe(404);
    }
    expect((await app.inject({ method: 'POST', url: '/mcp', payload: {} })).statusCode).toBe(404);
  } finally {
    await app.close();
    rmSync(webRoot, { recursive: true, force: true });
  }
});

test('isolated MCP probe can initialize and read health through the official SDK', async () => {
  const app = buildApp({ storage: storage(), protocolProbe: true });
  async function call(method: string, params: object) {
    const response = await app.inject({
      method: 'POST', url: '/mcp',
      headers: { accept: 'application/json, text/event-stream' },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    });
    expect(response.statusCode).toBe(200);
    const body = response.body.match(/^data: (.+)$/m)?.[1] ?? response.body;
    return JSON.parse(body).result;
  }
  try {
    const result = await call('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'smoke', version: '1' },
    });
    expect(result.serverInfo).toEqual({ name: 'prism', version });
    expect(result.capabilities.tools).toBeUndefined();
    const { contents } = await call('resources/read', { uri: 'prism://service/health' });
    expect(JSON.parse(contents[0].text)).toEqual((await app.inject('/health')).json());
  } finally {
    await app.close();
  }
});
