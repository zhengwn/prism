import { chromium, expect, test, type Page } from '@playwright/test';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { json, text } from 'node:stream/consumers';
import { startHttpsGateway } from '../helpers/https.js';
import { buildApp } from '../../apps/server/dist/app.js';
import { Documents, officialSkillBody, OwnerAuth } from '../../packages/core/dist/index.js';
import { openMemoryStorage, openStorage } from '../../packages/database/dist/index.js';

test('OAuth requires owner consent, limits a client to a read-only subtree and supports revocation', async ({ page }) => {
  await exerciseConsent(page);
});

test('a trusted HTTPS gateway preserves OAuth discovery, callback issuer and MCP authorization', async () => {
  await exerciseGateway();
});

test('a cloud client requesting edits gets only read access when the owner accepts the default', async () => {
  await exerciseGateway({ request: 'write', approve: 'read' });
});

for (const access of ['read', 'create', 'write'] as const) {
  test('a dynamically registered HTTPS client gets the approved ' + access + ' tools and can verify the revision', async () => {
    await exerciseGateway({ request: access, approve: access });
  });
}

const scopes = { read: 'prism:read', create: 'prism:read prism:create', write: 'prism:read prism:create prism:write' };
type CloudGrant = { request: keyof typeof scopes; approve: keyof typeof scopes };
type Gateway = Awaited<ReturnType<typeof startHttpsGateway>>;

async function exerciseGateway(cloud?: CloudGrant) {
  const proxy = await startHttpsGateway();
  try {
    // Trust only this fixture's ephemeral certificate key in the test browser.
    const key = new X509Certificate(proxy.ca).publicKey.export({ type: 'spki', format: 'der' });
    const pin = createHash('sha256').update(key).digest('base64');
    const browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + pin] });
    try {
      await exerciseConsent(await browser.newPage({ locale: 'zh-CN' }), proxy, cloud);
    } finally {
      await browser.close();
    }
  } finally {
    await proxy.close();
  }
}

// Start with just the MCP URL and the client's own callback, without any Web cookies.
async function discoverAndRegister(proxy: Gateway, redirectUri: string) {
  const { request, origin } = proxy;
  const challenge = await request('/mcp', {
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, body: '{}',
  });
  expect(challenge.statusCode).toBe(401);
  challenge.resume();
  const metadata = challenge.headers['www-authenticate']?.match(/resource_metadata="([^"]+)"/)?.[1];
  expect(metadata).toBe(origin + '/.well-known/oauth-protected-resource/mcp');
  const resource = await json(await request(new URL(metadata!).pathname)) as {
    resource: string; authorization_servers: string[];
  };
  expect(resource.resource).toBe(origin + '/mcp');
  expect(resource.authorization_servers).toEqual([origin]);
  const issuer = new URL('/.well-known/oauth-authorization-server', resource.authorization_servers[0]);
  const server = await json(await request(issuer.pathname)) as {
    issuer: string; authorization_endpoint: string; token_endpoint: string; registration_endpoint: string;
  };
  expect(server).toMatchObject({
    issuer: origin, authorization_endpoint: origin + '/auth', token_endpoint: origin + '/token',
    registration_endpoint: origin + '/register', code_challenge_methods_supported: ['S256'],
  });
  const response = await request(new URL(server.registration_endpoint).pathname, {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Atlas agent', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
      response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'],
    }),
  });
  expect(response.statusCode).toBe(201);
  const registration = await json(response) as { client_id: string };
  expect(registration).toMatchObject({ redirect_uris: [redirectUri], token_endpoint_auth_method: 'none' });
  expect(registration).not.toHaveProperty('client_secret');
  expect(registration.client_id).toBeTruthy();
  return {
    clientId: registration.client_id, authorization: server.authorization_endpoint,
    tokenPath: new URL(server.token_endpoint).pathname,
  };
}

async function exerciseConsent(page: Page, proxy?: Gateway, cloud?: CloudGrant) {
  // Keep callback values in memory and remove the query before asserting on the browser page.
  const callbacks: URLSearchParams[] = [];
  let leaked = false;
  const callback = createServer((request, reply) => {
    const target = new URL(request.url ?? '/', 'http://127.0.0.1');
    reply.setHeader('Cache-Control', 'no-store');
    reply.setHeader('Referrer-Policy', 'no-referrer');
    if (target.pathname === '/callback') {
      if (request.headers.cookie || request.headers.referer || request.headers.authorization) leaked = true;
      callbacks.push(target.searchParams);
      reply.writeHead(303, { Location: '/done' }).end();
    } else {
      reply.writeHead(target.pathname === '/done' ? 200 : 404).end();
    }
  });
  let callbackOrigin: string;
  if (cloud) {
    callbackOrigin = 'https://client.example.invalid';
    // Chromium also pauses requests within a redirect chain, unlike page.route.
    // Fulfil the cloud callback before any network access and clear the query immediately.
    const session = await page.context().newCDPSession(page);
    session.on('Fetch.requestPaused', async ({ request, requestId }) => {
      const target = new URL(request.url);
      if (target.pathname === '/callback') {
        if (Object.keys(request.headers).some(name => /^(cookie|referer|authorization)$/i.test(name))) leaked = true;
        callbacks.push(target.searchParams);
        await session.send('Fetch.fulfillRequest', { requestId, responseCode: 303, responseHeaders: [
          { name: 'Location', value: '/done' }, { name: 'Referrer-Policy', value: 'no-referrer' },
          { name: 'Cache-Control', value: 'no-store' },
        ] });
      } else {
        await session.send('Fetch.fulfillRequest', { requestId, responseCode: target.pathname === '/done' ? 200 : 404 });
      }
    });
    await session.send('Fetch.enable', { patterns: [{ urlPattern: callbackOrigin + '/*', requestStage: 'Request' }] });
  } else {
    callback.listen(0, '127.0.0.1');
    await once(callback, 'listening');
    const bound = callback.address();
    if (!bound || typeof bound === 'string') throw new Error('Missing callback address');
    callbackOrigin = 'http://127.0.0.1:' + bound.port;
  }
  const redirectUri = callbackOrigin + '/callback';
  const dir = proxy && mkdtempSync(join(tmpdir(), 'prism-tls-consent-'));
  const storage = dir ? openStorage(dir) : openMemoryStorage();
  const app = buildApp({
    storage, webRoot: resolve('apps/web/dist'), ...(!cloud && { oauthRedirectUri: redirectUri }),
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

    const { clientId, authorization, tokenPath } = cloud && proxy
      ? await discoverAndRegister(proxy, redirectUri)
      : { clientId: 'prism-local', authorization: origin + '/auth', tokenPath: '/token' };
    expect(storage.agents.list(owner)).toHaveLength(0);
    const connectionName = cloud ? new URL(redirectUri).hostname : 'Atlas reader';
    const requested = cloud?.request ?? 'write';
    const access = cloud?.approve ?? 'read';
    async function start() {
      const state = randomUUID();
      const verifier = randomBytes(32).toString('base64url');
      const params = new URLSearchParams({
        response_type: 'code', client_id: clientId, redirect_uri: redirectUri, resource, state,
        scope: scopes[requested], code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      });
      await page.goto(authorization + '?' + params);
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
    if (cloud) {
      await expect(page.getByText(/身份未经验证/)).toBeVisible();
      await expect(page.getByText(new URL(redirectUri).host, { exact: true })).toBeVisible();
    }
    const denied = await decide('拒绝访问', first.state);
    expect(denied.get('error')).toBe('access_denied');
    expect(denied.has('code')).toBe(false);
    expect(storage.agents.list(owner)).toHaveLength(0);

    const next = await start();
    const allow = page.getByRole('button', { name: '允许访问', exact: true });
    await expect(allow).toBeDisabled();
    await expect(page.getByRole('radio', { name: /只读/ })).toBeChecked();
    await expect(page.getByText(/默认只读。要让 Agent 写入/)).toHaveCount(requested === 'read' ? 0 : 1);
    await expect(page.getByRole('radio', { name: /仅建议/ })).toHaveCount(0);
    await page.getByRole('button', { name: '展开「项目」' }).click();
    await page.getByRole('radio', { name: child.title, exact: true }).check();
    await expect(page.getByText('「Atlas」及其全部子文档')).toBeVisible();
    if (cloud) {
      await expect(page.getByLabel('连接名称')).toHaveValue(connectionName);
      const create = page.getByRole('radio', { name: /读取和新增/ });
      const write = page.getByRole('radio', { name: /读取、新增和修订/ });
      await expect(create).toHaveCount(requested === 'read' ? 0 : 1);
      await expect(write).toHaveCount(requested === 'write' ? 1 : 0);
      if (access === 'create') await create.check();
      if (access === 'write') await write.check();
    } else {
      await page.getByLabel('连接名称').fill(connectionName);
      await page.getByRole('radio', { name: /读取、新增和修订/ }).check();
      await page.getByRole('radio', { name: /只读/ }).check();
    }
    expect(storage.agents.list(owner)).toHaveLength(0);
    const approved = await decide('允许访问', next.state);
    const code = approved.get('code');
    if (!code || approved.has('error')) throw new Error('Authorization code not issued');
    expect(storage.agents.list(owner)).toMatchObject([{
      name: connectionName, rootId: child.id, access, oauthClientId: clientId, revokedAt: null,
    }]);

    const exchange = await post(tokenPath, new URLSearchParams({
      grant_type: 'authorization_code', client_id: clientId, code, code_verifier: next.verifier,
      redirect_uri: redirectUri, resource,
    }).toString(), { 'Content-Type': 'application/x-www-form-urlencoded' });
    expect(exchange.status).toBe(200);
    const token = await exchange.json() as { access_token?: string; scope?: string };
    if (!token.access_token) throw new Error('Access token not issued');
    expect(token.scope).toBe(scopes[access]);
    const rpc = (method: string, params: object, credential = token.access_token) =>
      post('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), {
        Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
        Authorization: 'Bearer ' + credential,
      });
    async function result<T>(method: string, params: object, credential?: string) {
      const response = await rpc(method, params, credential);
      expect(response.status).toBe(200);
      const body = await response.text();
      return JSON.parse(body.match(/^data: (.+)$/m)?.[1] ?? body).result as T;
    }
    const hello = await result<{ instructions: string }>('initialize', {
      protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Atlas', version: '1' },
    });
    expect(hello.instructions === officialSkillBody).toBe(true);
    const call = async <T = unknown>(name: string, args: object, credential?: string) =>
      (await result<{ structuredContent: T }>('tools/call', { name, arguments: args }, credential)).structuredContent;
    const read = (id: string, credential?: string) => call('prism_read_document', { document_id: id }, credential);
    expect(await read(child.id)).toMatchObject({ documentId: child.id, body: child.markdown });
    expect(await read(parent.id)).toEqual({ code: 'unavailable' });

    const list = await result<{ tools: { name: string }[] }>('tools/list', {});
    const names = list.tools.map(tool => tool.name);
    expect(names.includes('prism_create_document')).toBe(access !== 'read');
    expect(names.includes('prism_update_document')).toBe(access === 'write');
    const actions = {
      read: ['read'], create: ['read', 'createChild'], write: ['read', 'createChild', 'update'],
    }[access];
    expect(await call('prism_list_roots', {})).toMatchObject({ items: [{ documentId: child.id, actions }] });
    if (access !== 'read') {
      const body = '首次离线启动成功。';
      const created = await call<{ documentId: string }>('prism_create_document', {
        request_id: randomUUID(), parent_id: child.id, title: '验收记录', body,
      });
      const document_id = created.documentId;
      const link = origin + '/#doc/' + document_id + '/revisions/';
      expect(created).toMatchObject({ state: 'accepted', revision: 1, url: link + '1' });
      expect(await call('prism_read_document', { document_id, revision: 1 })).toMatchObject({
        body, revision: 1, author: { type: 'agent', name: connectionName },
      });
      if (access === 'write') {
        const note = '升级安装未验证。';
        expect(await call('prism_update_document', {
          request_id: randomUUID(), document_id, base_revision: 1, changes: { body: { op: 'append', text: note } },
        })).toMatchObject({ state: 'accepted', revision: 2, url: link + '2' });
        expect(await call('prism_read_document', { document_id, revision: 2 })).toMatchObject({ body: body + note, revision: 2 });
      }
    }

    // Neither a signed-in browser nor an earlier grant may approve another connection.
    const repeat = await start();
    await expect(allow).toBeDisabled();
    await expect(page.getByLabel('连接名称')).toHaveValue(cloud ? connectionName : '');
    expect((await decide('拒绝访问', repeat.state)).get('error')).toBe('access_denied');
    expect(storage.agents.list(owner)).toHaveLength(1);
    await page.goto(origin);
    await page.getByRole('button', { name: 'Agent 接入' }).click();
    const panel = page.getByRole('dialog');
    await expect(panel.getByText(connectionName)).toBeVisible();
    await expect(panel.getByText(clientId, { exact: true })).toBeVisible();
    await expect(panel.getByRole('button', { name: '更换密钥' })).toHaveCount(0);
    page.once('dialog', dialog => dialog.accept());
    await panel.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(panel.getByText('已撤销')).toBeVisible();
    const deniedRead = (credential?: string) => rpc('tools/call', {
      name: 'prism_read_document', arguments: { document_id: child.id },
    }, credential);
    expect((await deniedRead()).status).toBe(401);
    if (cloud?.request === 'read') {
      // The owner can still provision an independent API key for clients without OAuth.
      await page.keyboard.press('Escape');
      await page.goto(origin + '/#doc/' + child.id);
      await page.getByRole('button', { name: '授权 Agent', exact: true }).click();
      await panel.getByText('使用 API Key（兼容方式）', { exact: true }).click();
      await panel.getByLabel('连接名称').fill('Key reader');
      await panel.getByRole('button', { name: '生成 API Key' }).click();
      await expect(panel.getByText('连接密钥已生成')).toBeVisible();
      await page.evaluate(() => {
        let value = '';
        Object.defineProperty(navigator, 'clipboard', { value: {
          writeText: async (text: string) => { value = text; }, readText: async () => value,
        } });
      });
      async function copyKeySetup() {
        const key = await panel.locator('code').last().innerText();
        await panel.getByRole('button', { name: '复制接入指令' }).click();
        const prompt = await page.evaluate(() => navigator.clipboard.readText());
        expect(prompt.includes(resource) && prompt.includes('Bearer Token')).toBe(true);
        expect(prompt.includes(key) || prompt.includes('Key reader') || /OAuth|同机/i.test(prompt)).toBe(false);
        return key;
      }
      const key = await copyKeySetup();
      await panel.getByRole('button', { name: '已保存密钥' }).click();
      expect(await read(child.id, key)).toMatchObject({ documentId: child.id, body: child.markdown });
      page.once('dialog', dialog => dialog.accept());
      await panel.getByRole('button', { name: '更换密钥' }).click();
      await expect(panel.getByText('连接密钥已生成')).toBeVisible();
      const replacement = await copyKeySetup();
      expect((await deniedRead(key)).status).toBe(401);
      expect(await read(child.id, replacement)).toMatchObject({ documentId: child.id, body: child.markdown });
      await panel.getByRole('button', { name: '已保存密钥' }).click();
      await expect(panel.locator('textarea')).toHaveValue(/OAuth/);
      expect((await deniedRead()).status).toBe(401);
    }
  } finally {
    await page.close();
    app.server.closeAllConnections();
    await app.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (callback.listening) {
      callback.closeAllConnections();
      await new Promise<void>(done => callback.close(() => done()));
    }
  }
}
