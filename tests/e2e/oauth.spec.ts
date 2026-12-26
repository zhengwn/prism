import { chromium, expect, test, type Page } from '@playwright/test';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { text } from 'node:stream/consumers';
import { startHttpsGateway } from '../helpers/https.js';
import { buildApp } from '../../apps/server/dist/app.js';
import { Documents, OwnerAuth } from '../../packages/core/dist/index.js';
import { openMemoryStorage, openStorage } from '../../packages/database/dist/index.js';

test('OAuth requires owner consent, limits a client to a read-only subtree and supports revocation', async ({ page }) => {
  await exerciseConsent(page);
});

test('a trusted HTTPS gateway preserves OAuth discovery, callback issuer and MCP authorization', async () => {
  const proxy = await startHttpsGateway();
  try {
    // Trust only this fixture's ephemeral certificate key in the test browser.
    const key = new X509Certificate(proxy.ca).publicKey.export({ type: 'spki', format: 'der' });
    const pin = createHash('sha256').update(key).digest('base64');
    const browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + pin] });
    try {
      await exerciseConsent(await browser.newPage({ locale: 'zh-CN' }), proxy);
    } finally {
      await browser.close();
    }
  } finally {
    await proxy.close();
  }
});

async function exerciseConsent(page: Page, proxy?: Awaited<ReturnType<typeof startHttpsGateway>>) {
  // Keep callback values in memory and remove the query before asserting on the browser page.
  const callbacks: URLSearchParams[] = [];
  let leaked = false;
  const callback = createServer((request, reply) => {
    const target = new URL(request.url ?? '/', 'http://127.0.0.1');
    reply.setHeader('Cache-Control', 'no-store');
    reply.setHeader('Referrer-Policy', 'no-referrer');
    if (target.pathname === '/callback') {
      if (request.headers.cookie || request.headers.referer) leaked = true;
      callbacks.push(target.searchParams);
      reply.writeHead(303, { Location: '/done' }).end();
    } else {
      reply.writeHead(target.pathname === '/done' ? 200 : 404).end();
    }
  });
  callback.listen(0, '127.0.0.1');
  await once(callback, 'listening');
  const bound = callback.address();
  if (!bound || typeof bound === 'string') throw new Error('Missing callback address');
  const callbackOrigin = 'http://127.0.0.1:' + bound.port;
  const redirectUri = callbackOrigin + '/callback';
  const dir = proxy && mkdtempSync(join(tmpdir(), 'prism-tls-consent-'));
  const storage = dir ? openStorage(dir) : openMemoryStorage();
  const app = buildApp({
    storage, webRoot: resolve('apps/web/dist'), oauthRedirectUri: redirectUri,
    ...(proxy ? { gateway: proxy.gateway, gatewayMcp: true } : { localMcp: true }),
  });
  try {
    const upstream = await app.listen({ host: '127.0.0.1', port: 0 });
    proxy?.connect(upstream);
    const origin = proxy?.origin ?? upstream;
    async function post(path: string, body: string, headers: Record<string, string>) {
      if (!proxy) return fetch(origin + path, { method: 'POST', redirect: 'error', headers, body });
      const response = await proxy.request(path, { body, headers });
      return new Response(await text(response), { status: response.statusCode! });
    }
    const resource = origin + '/mcp';
    const auth = new OwnerAuth(storage.auth);
    const username = 'tester';
    const password = randomUUID();
    await auth.authenticate('setup', { username, password, code: auth.issueCode('setup') });
    const owner = storage.auth.owner()!.id;
    const docs = new Documents(storage.documents);
    const parent = docs.write(owner, null, { title: '项目', baseVersion: 0, requestId: randomUUID() });
    const child = docs.write(owner, null, {
      title: 'Atlas', parentId: parent.id, markdown: '仅测试机 A', baseVersion: 0, requestId: randomUUID(),
    });

    const clientId = 'prism-local';
    async function start() {
      const state = randomUUID();
      const verifier = randomBytes(32).toString('base64url');
      const params = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirectUri, resource, state,
        scope: 'prism:read prism:create prism:write', code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      });
      await page.goto(origin + '/auth?' + params);
      return { state, verifier };
    }

    async function decide(name: string, state: string) {
      await page.getByRole('button', { name, exact: true }).click();
      await page.waitForURL(callbackOrigin + '/done');
      expect(leaked).toBe(false);
      const result = callbacks.shift();
      if (!result || result.get('state') !== state || result.get('iss') !== origin) {
        throw new Error('Missing or mismatched authorization response');
      }
      return result;
    }

    const first = await start();
    await expect(page.getByRole('heading', { name: '登录 Prism' })).toBeVisible();
    await expect(page.getByText(parent.title, { exact: true })).toHaveCount(0);
    await page.getByLabel('用户名').fill(username);
    await page.getByLabel('密码', { exact: true }).fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await expect(page.getByRole('heading', { name: '授权 OAuth 客户端' })).toBeVisible();
    await expect(page.getByText(clientId, { exact: true })).toBeVisible();
    await expect(page.getByText(redirectUri, { exact: true })).toBeVisible();
    const denied = await decide('拒绝访问', first.state);
    expect(denied.get('error')).toBe('access_denied');
    expect(denied.has('code')).toBe(false);
    expect(storage.agents.list(owner)).toHaveLength(0);

    const next = await start();
    const allow = page.getByRole('button', { name: '允许访问', exact: true });
    await expect(allow).toBeDisabled();
    await expect(page.getByRole('radio', { name: /只读/ })).toBeChecked();
    await expect(page.getByRole('radio', { name: /仅建议/ })).toHaveCount(0);
    await page.getByRole('button', { name: '展开「项目」' }).click();
    await page.getByRole('radio', { name: child.title, exact: true }).check();
    await expect(page.getByText('「Atlas」及其全部子文档')).toBeVisible();
    await page.getByLabel('连接名称').fill('Atlas reader');
    await page.getByRole('radio', { name: /读取、新增和修订/ }).check();
    await page.getByRole('radio', { name: /只读/ }).check();
    expect(storage.agents.list(owner)).toHaveLength(0);
    const approved = await decide('允许访问', next.state);
    const code = approved.get('code');
    if (!code || approved.has('error')) throw new Error('Authorization code not issued');
    expect(storage.agents.list(owner)).toMatchObject([{
      name: 'Atlas reader', rootId: child.id, access: 'read', oauthClientId: clientId, revokedAt: null,
    }]);

    const exchange = await post('/token', new URLSearchParams({
      grant_type: 'authorization_code', client_id: clientId, code, code_verifier: next.verifier,
      redirect_uri: redirectUri, resource,
    }).toString(), { 'Content-Type': 'application/x-www-form-urlencoded' });
    expect(exchange.status).toBe(200);
    const token = await exchange.json() as { access_token?: string; scope?: string };
    if (!token.access_token) throw new Error('Access token not issued');
    expect(token.scope).toBe('prism:read');
    const read = (documentId: string) => post('/mcp', JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'prism_read_document', arguments: { document_id: documentId },
      },
    }), {
      Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
      Authorization: 'Bearer ' + token.access_token,
    });
    async function result(id: string) {
      const response = await read(id);
      expect(response.status).toBe(200);
      const body = await response.text();
      return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body).result.structuredContent;
    }
    expect(await result(child.id)).toMatchObject({ documentId: child.id, body: child.markdown });
    expect(await result(parent.id)).toEqual({ code: 'unavailable' });

    // Neither a signed-in browser nor an earlier grant may approve another connection.
    const repeat = await start();
    await expect(allow).toBeDisabled();
    await expect(page.getByLabel('连接名称')).toHaveValue('');
    expect((await decide('拒绝访问', repeat.state)).get('error')).toBe('access_denied');
    expect(storage.agents.list(owner)).toHaveLength(1);
    await page.goto(origin);
    await page.getByRole('button', { name: 'Agent 接入' }).click();
    const panel = page.getByRole('dialog');
    await expect(panel.getByText('Atlas reader')).toBeVisible();
    await expect(panel.getByText(clientId, { exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: '更换密钥' })).toHaveCount(0);
    page.once('dialog', dialog => dialog.accept());
    await panel.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(panel.getByText('已撤销')).toBeVisible();
    expect((await read(child.id)).status).toBe(401);
  } finally {
    await page.close();
    app.server.closeAllConnections();
    await app.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    callback.closeAllConnections();
    await new Promise<void>(done => callback.close(() => done()));
  }
}
