import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';
import { buildApp } from '../../apps/server/src/app.js';
import { backupStorage, openMemoryStorage, openStorage, restoreStorage } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { Agents, Documents, OwnerAuth } from '../../packages/core/src/index.js';

const callback = 'http://127.0.0.1:33671/callback';
const client = 'prism-local';
const read = 'prism:read';
const full = 'prism:read prism:create prism:write';
type Tokens = { access_token: string; refresh_token: string; expires_in: number; scope: string };

function temporaryDirectory() {
  const directory = mkdtempSync(join(tmpdir(), 'prism-oauth-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

type Services = Pick<Parameters<typeof buildApp>[0], 'embedding' | 'backend'>;

async function fixture(directory?: string, oauthClients?: { clientId: string; redirectUri: string }[], services: Services = {}) {
  let storage = directory ? openStorage(directory) : openMemoryStorage();
  if (services.backend) storage.documents.delivery.switchTarget(null, services.backend.fingerprint, []);
  let app = buildApp({ storage, ...services, localMcp: true, ...(oauthClients ? { oauthClients } : { oauthRedirectUri: callback }) });
  async function close() {
    app.server.closeAllConnections();
    await app.close();
  }
  onTestFinished(close);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const resource = origin + '/mcp';
  const auth = new OwnerAuth(storage.auth);
  const login = await auth.authenticate('setup', {
    username: 'tester', password: randomUUID(), code: auth.issueCode('setup'),
  });
  if (typeof login === 'string') throw new Error('Fixture setup failed');
  const owner = storage.auth.owner()!.id;
  let docs = new Documents(storage.documents, undefined, services.embedding, services.backend);
  let agents = new Agents(storage.agents);
  const add = (title: string, parentId?: string) =>
    docs.write(owner, null, { requestId: randomUUID(), baseVersion: 0, title, parentId });
  const parent = add('Private');
  const root = add('Atlas', parent.id);
  const verifier = randomBytes(32).toString('base64url');
  const query = {
    response_type: 'code', resource, client_id: client, redirect_uri: callback, scope: full, state: randomUUID(),
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
  async function restart({ data = directory, redirectUri = callback } = {}) {
    if (!data) throw new Error('Restart requires an isolated data directory');
    await close();
    storage = openStorage(data);
    docs = new Documents(storage.documents, undefined, services.embedding, services.backend);
    agents = new Agents(storage.agents);
    app = buildApp({ storage, ...services, localMcp: true, oauthRedirectUri: redirectUri });
    query.redirect_uri = redirectUri;
    // Changing the issuer would invalidate the audience independently of the data under test.
    const bound = await app.listen({ host: '127.0.0.1', port: Number(new URL(origin).port) });
    expect(bound).toBe(origin);
  }
  const cookies = new Map<string, string>();
  async function browser(url: string, options: RequestInit = {}) {
    const dest = new URL(url, origin);
    if (dest.origin !== origin) throw new Error('External navigation is disabled');
    const headers = new Headers(options.headers);
    // Do not pool a socket across two different servers bound to the same ephemeral port.
    headers.set('Connection', 'close');
    headers.set('Cookie', [...cookies].map(([name, value]) => name + '=' + value).join('; '));
    const response = await fetch(dest, { ...options, headers, redirect: 'manual' });
    for (const entry of response.headers.getSetCookie()) {
      const [name, value] = entry.split(';')[0]!.split('=');
      if (name && value) cookies.set(name, value);
    }
    return response;
  }
  const start = (params = {}) => browser('/auth?' + new URLSearchParams({ ...query, ...params }));
  const post = (url: string, input: object, from = origin) => browser(url, {
    method: 'POST', headers: { origin: from, 'X-Prism-Request': 'web', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const signIn = () => cookies.set(storage.temporary ? 'prism_agent_test_session' : 'prism_session', login.token);
  const approve = { approve: true, rootId: root.id, name: 'Reviewer', access: 'write' };
  async function begin(params = {}) {
    const response = await start(params);
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location')!, origin);
    expect(location.origin).toBe(origin);
    expect(location.hash.startsWith('#oauth/')).toBe(true);
    return '/api/v1/' + location.hash.slice(1);
  }
  async function authorize(access = 'write') {
    signIn();
    const path = await begin();
    const result = await post(path, { ...approve, access });
    expect(result.status).toBe(200);
    const resume = await browser((await result.json()).redirect);
    expect(resume.status).toBe(303);
    const redirect = new URL(resume.headers.get('location')!, origin);
    expect(redirect.origin + redirect.pathname).toBe(query.redirect_uri);
    expect(redirect.searchParams.get('state')).toBe(query.state);
    expect(redirect.searchParams.get('error')).toBeNull();
    expect(redirect.searchParams.has('code')).toBe(true);
    return redirect.searchParams.get('code')!;
  }
  const form = (path: string, data: Record<string, string>) => fetch(origin + path, {
    method: 'POST', headers: { Connection: 'close' },
    body: new URLSearchParams({ client_id: client, ...data }), redirect: 'manual',
  });
  const exchange = (code: string, extra = {}) => form('/token', {
    grant_type: 'authorization_code', code, resource, code_verifier: verifier, redirect_uri: query.redirect_uri, ...extra,
  });
  const refresh = (refresh_token: string, extra = {}) => form('/token', {
    grant_type: 'refresh_token', refresh_token, resource, ...extra,
  });
  const mcp = (token?: string, name = 'prism_list_roots', args = {}) => fetch(resource, {
    method: 'POST', headers: {
      Connection: 'close', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
      ...(token && { Authorization: 'Bearer ' + token }),
    },
    body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } }),
  });
  return {
    get app() { return app; }, get docs() { return docs; }, get agents() { return agents; },
    origin, resource, owner, parent, root, browser, signIn, start, begin, restart, verifier, cookie: login.token,
    approve, authorize, post, form, exchange, refresh, mcp };
}

test('OAuth requires explicit local MCP and an exact loopback callback', () => {
  const storage = openMemoryStorage();
  try {
    expect(() => buildApp({ storage, oauthRedirectUri: callback })).toThrow(/MCP/i);
    expect(() => buildApp({ storage: { ...storage, temporary: false }, localMcp: false, oauthRedirectUri: callback }))
      .toThrow(/MCP/i);
    for (const uri of ['https://example.invalid/cb', 'http://127.0.0.1/cb', callback + '?x', callback + '#fragment',
      'http://127.0.0.1:9887/api/callback', 'http://127.0.0.1:9887/auth']) {
      expect(() => buildApp({ storage, localMcp: true, oauthRedirectUri: uri })).toThrow('loopback');
    }
  } finally {
    storage.close();
  }
});

test('MCP discovery pins the actual resource and authorization requires both a bound interaction and an owner', async () => {
  const { origin, resource, app, browser, start, begin, approve, post, signIn, agents, owner, mcp } = await fixture();
  const missing = await mcp();
  expect(missing.status).toBe(401);
  const metadataPath = '/.well-known/oauth-protected-resource/mcp';
  expect(missing.headers.get('www-authenticate')).toContain('resource_metadata="' + origin + metadataPath + '"');
  const metadata = await browser(metadataPath, { headers: { 'X-Forwarded-Host': 'example.invalid' } });
  expect(await metadata.json()).toMatchObject({ resource, authorization_servers: [origin] });
  expect((await app.inject({ url: metadataPath, headers: { host: 'localhost:8787' } })).statusCode).toBe(403);
  expect(await (await browser('/.well-known/oauth-authorization-server')).json()).toMatchObject({
    issuer: origin, authorization_endpoint: origin + '/auth', token_endpoint: origin + '/token',
    code_challenge_methods_supported: ['S256'],
  });
  for (const extra of [{ client_id: 'unknown' }, { dpop_jkt: 'unsupported' }, { redirect_uri: 'http://127.0.0.1:33672/callback' },
    { resource: origin + '/private' }, { scope: 'prism:write' }]) {
    const rejected = await start(extra);
    expect(rejected.status).toBe(400);
    expect(rejected.headers.has('location')).toBe(false);
  }
  const path = await begin({ scope: read });
  expect((await browser(path)).status).toBe(401);
  expect((await post(path, approve)).status).toBe(401);
  signIn();
  expect((await browser(path + 'x')).status).toBe(400);
  expect(await (await browser(path)).json()).toEqual({ clientId: client, redirectUri: callback, maxAccess: 'read' });
  expect((await post(path, approve, 'https://example.invalid')).status).toBe(403);
  expect((await post(path, approve)).status).toBe(400);
  expect((await post(path, { ...approve, access: 'read', ownerId: owner })).status).toBe(400);
  expect((await post(path, { ...approve, access: 'read', rootId: 'absent' })).status).toBe(400);
  const denied = await post(path, { approve: false });
  expect(denied.status).toBe(200);
  expect((await post(path, { ...approve, access: 'read' })).status).toBe(400);
  const resume = await browser((await denied.json()).redirect);
  expect(new URL(resume.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
  expect(agents.list(owner)).toEqual([]);
});

test('only one approval wins and owner revocation before code exchange prevents issuance', async () => {
  const { signIn, begin, approve, post, agents, owner, browser, exchange } = await fixture();
  signIn();
  const path = await begin();
  const responses = await Promise.all([post(path, approve), post(path, approve)]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 400]);
  const resume = await browser((await responses.find(r => r.ok)!.json()).redirect);
  const code = new URL(resume.headers.get('location')!).searchParams.get('code');
  expect(Boolean(code)).toBe(true);
  const connections = agents.list(owner);
  expect(connections).toHaveLength(1);
  expect((await post('/api/v1/agents/' + connections[0]!.id + '/revoke', {})).status).toBe(200);
  const denied = await exchange(code!);
  expect(denied.status).toBe(400);
  expect(Object.hasOwn(await denied.json(), 'access_token')).toBe(false);
});

test('authorization code, scoped MCP writes and rotating refresh tokens use one revocable identity', async () => {
  const { authorize, exchange, refresh, agents, docs, owner, parent, root, mcp } = await fixture();
  const issued = await exchange(await authorize());
  expect(issued.status).toBe(200);
  expect(issued.headers.get('cache-control')).toContain('no-store');
  const tokens: Tokens = await issued.json();
  expect(tokens.scope).toBe(full);
  expect(tokens.expires_in).toBe(600);
  const first = agents.list(owner)[0]!;
  expect(first).toMatchObject({ rootId: root.id, oauthClientId: client });
  expect(await (await mcp(tokens.access_token)).text()).toContain('Atlas');
  expect(await (await mcp(tokens.access_token, 'prism_read_document', { document_id: parent.id })).text()).toContain('unavailable');
  const input = { document_id: root.id, base_revision: 1, request_id: 'edit', changes: { title: 'Revised' } };
  expect(await (await mcp(tokens.access_token, 'prism_update_document', input)).text()).toContain('accepted');
  expect(docs.read(owner, root.id)).toMatchObject({ version: 2, title: 'Revised', authorId: first.id });
  const rotated = await refresh(tokens.refresh_token);
  expect(rotated.status).toBe(200);
  const next: Tokens = await rotated.json();
  expect(Boolean(next.refresh_token && next.refresh_token !== tokens.refresh_token)).toBe(true);
  expect(await (await mcp(next.access_token, 'prism_update_document', input)).text()).toContain('accepted');
  expect(docs.read(owner, root.id).version).toBe(2);
  expect((await refresh(tokens.refresh_token)).status).toBe(400);
  expect((await refresh(next.refresh_token)).status).toBe(400);
  expect((await mcp(next.access_token)).status).toBe(401);
  expect(agents.list(owner)[0]?.revokedAt).toBeTypeOf('number');
});

test('owner can narrow scope, reauthorization needs consent and revocation closes both token paths', async () => {
  const { authorize, exchange, refresh, agents, owner, root, mcp, form, post } = await fixture();
  const a: Tokens = await (await exchange(await authorize('read'))).json();
  expect(a.scope).toBe(read);
  const guide = () => mcp(a.access_token, 'prism_get_skill', { skill_id: 'prism' });
  expect(await (await guide()).text()).toContain('prism_search');
  const first = agents.list(owner)[0]!;
  const b: Tokens = await (await exchange(await authorize('create'))).json();
  expect(b.scope).toBe('prism:read prism:create');
  expect(agents.list(owner)).toHaveLength(2);
  const key = agents.create(owner, { name: 'Key', rootId: root.id });
  expect((await post('/api/v1/agents/' + first.id + '/rotate', {})).status).toBe(404);
  expect((await post('/api/v1/agents/' + first.id + '/revoke', {})).status).toBe(200);
  expect((await refresh(a.refresh_token)).status).toBe(400);
  expect((await mcp(a.access_token)).status).toBe(401);
  expect((await guide()).status).toBe(401);
  expect((await mcp(b.access_token)).status).toBe(200);
  expect((await form('/token/revocation', { token: b.refresh_token })).status).toBe(200);
  expect((await mcp(b.access_token)).status).toBe(401);
  expect((await mcp(key.apiKey)).status).toBe(200);
});

function pause() {
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const ready = new Promise<void>(resolve => { release = resolve; });
  return {
    wait() { entered(); return ready; },
    async during(request: Promise<string>, change: () => void | Promise<void>) {
      try {
        await Promise.race([started, request.then(() => { throw new Error('Request finished before the expected wait'); })]);
        await change();
      } finally {
        release();
      }
      return request;
    },
  };
}

// Change a single persistent credential while the resolver's original session
// is still active. Normal HTTP revocation also revokes the entire connection.
function changeRecord(dir: string, sql: string, ...args: string[]) {
  const db = new Database(join(dir, 'prism.db'));
  try {
    expect(db.prepare(sql).run(...args).changes).toBe(1);
  } finally {
    db.close();
  }
}

test.each(['removed', 'expired', 'narrowed', 'revoked', 'past grant expiry'])(
  'an access token %s during embedding does not release hits or send a second batch', async change => {
  const dir = temporaryDirectory();
  const gate = pause();
  let calls = 0;
  const { authorize, exchange, mcp, form, agents, owner, browser } = await fixture(dir, undefined, {
    embedding: {
      key: 'test',
      async embed(texts) {
        calls++;
        await gate.wait();
        return texts.map(() => [1, 0]);
      },
    },
  });
  const tokens: Tokens = await (await exchange(await authorize())).json();
  const query = mcp(tokens.access_token, 'prism_search', { mode: 'hybrid', query: 'Atlas' }).then(r => r.text());
  const response = await gate.during(query, async () => {
    if (change === 'removed') changeRecord(dir, "DELETE FROM oauth_records WHERE model='AccessToken'");
    if (change === 'expired') changeRecord(dir, "UPDATE oauth_records SET expires_at=0 WHERE model='AccessToken'");
    if (change === 'past grant expiry') changeRecord(dir, "UPDATE oauth_records SET expires_at=0 WHERE model='Grant'");
    if (change === 'narrowed') changeRecord(dir,
      "UPDATE oauth_records SET payload=json_set(payload,'$.scope',?) WHERE model='AccessToken'", read);
    if (change === 'revoked') {
      expect((await form('/token/revocation', { token: tokens.access_token, token_type_hint: 'access_token' })).status).toBe(200);
    }
  });
  expect(response).toContain('unauthorized');
  expect(response).not.toContain('Atlas');
  expect(calls).toBe(1);
  const inactive = change === 'revoked' || change === 'past grant expiry';
  const [connection] = agents.list(owner);
  expect(connection!.revokedAt !== null).toBe(inactive);
  expect((await browser('/api/v1/agents/' + connection!.id + '/scope')).status).toBe(inactive ? 404 : 200);
  if (change !== 'narrowed') expect((await mcp(tokens.access_token)).status).toBe(401);
});

test('narrow refresh leaves an existing token valid; rejected grant scopes block in-flight S3 reads for the wider token only', async () => {
  const dir = temporaryDirectory();
  const embedding = pause();
  const download = pause();
  const bytes = Buffer.from('isolated evidence');
  const { authorize, exchange, refresh, mcp, docs, owner, root, resource } = await fixture(dir, undefined, {
    embedding: { key: 'test', async embed(texts) { await embedding.wait(); return texts.map(() => [1, 0]); } },
    backend: {
      fingerprint: createHash('sha256').update('test').digest('hex'),
      async get() { await download.wait(); return bytes; },
      async put(_file, data) { expect(Buffer.from(data)).toEqual(bytes); },
      close() {},
    },
  });
  const upload = randomUUID();
  await docs.attachments.receive(owner, { id: upload, name: 'a.txt', size: bytes.length, offset: 0 }, bytes);
  const page = docs.write(owner, root.id, { requestId: randomUUID(), baseVersion: 1, uploadIds: [upload] });
  const tokens: Tokens = await (await exchange(await authorize())).json();
  const query = mcp(tokens.access_token, 'prism_search', { mode: 'hybrid', query: 'Atlas' }).then(r => r.text());
  let reader!: Tokens;
  const result = await embedding.during(query, async () => {
    reader = await (await refresh(tokens.refresh_token, { scope: read })).json();
    expect(reader.scope).toBe(read);
  });
  expect(result).toContain('Atlas');
  const readFile = (token: string) => mcp(token, 'prism_read_attachment', {
    attachment_id: page.attachments![0]!.id, offset: 0,
  }).then(r => r.text());
  const response = await download.during(readFile(tokens.access_token), () => {
    changeRecord(dir, `UPDATE oauth_records
      SET payload=json_set(payload,'$.rejected',json_object('resources',json_object(?,?))) WHERE model='Grant'`,
    resource, 'prism:write');
  });
  expect(response).toContain('unauthorized');
  expect(response).not.toContain('base64');
  expect((await mcp(tokens.access_token)).status).toBe(401);
  expect(await readFile(reader.access_token)).toContain(bytes.toString('base64'));
});

test('a removed OAuth access token cannot finish a remote upload or bind it using a new token', async () => {
  const dir = temporaryDirectory();
  const gate = pause();
  const { authorize, exchange, refresh, mcp, root } = await fixture(dir, undefined, {
    backend: {
      fingerprint: createHash('sha256').update('test').digest('hex'),
      async get() { throw new Error('unused'); },
      async put() { await gate.wait(); },
      close() {},
    },
  });
  const tokens: Tokens = await (await exchange(await authorize())).json();
  const upload = randomUUID();
  const pending = mcp(tokens.access_token, 'prism_upload_attachment', {
    upload_id: upload, name: 'a.txt', size: 1, offset: 0, base64: 'YQ==',
  }).then(r => r.text());
  const result = await gate.during(pending, () => changeRecord(dir, "DELETE FROM oauth_records WHERE model='AccessToken'"));
  expect(result).toContain('unauthorized');
  expect(result).not.toContain('complete');
  const next: Tokens = await (await refresh(tokens.refresh_token)).json();
  expect(await (await mcp(next.access_token, 'prism_update_document', {
    document_id: root.id, request_id: randomUUID(), base_revision: 1, changes: { upload_ids: [upload] },
  })).text()).toContain('attachment_unavailable');
});

test('wrong PKCE, code reuse and wrong resource cannot yield usable tokens', async () => {
  const { authorize, exchange, mcp, origin } = await fixture();
  expect((await exchange(await authorize(), { code_verifier: 'x'.repeat(43) })).status).toBe(400);
  expect((await exchange(await authorize(), { resource: origin + '/different' })).status).toBe(400);
  const code = await authorize();
  const first = await exchange(code);
  expect(first.status).toBe(200);
  expect((await exchange(code)).status).toBe(400);
  expect((await mcp((await first.json()).access_token)).status).toBe(401);
});

async function issued(response: Response): Promise<Tokens> {
  expect(response.status).toBe(200);
  const tokens: Tokens = await response.json();
  expect(Boolean(tokens.access_token && tokens.refresh_token)).toBe(true);
  return tokens;
}

async function expectRejected(service: Awaited<ReturnType<typeof fixture>>, tokens: Tokens) {
  expect((await service.mcp(tokens.access_token)).status).toBe(401);
  const denied = await service.refresh(tokens.refresh_token);
  expect(denied.status).toBe(400);
  expect(Object.hasOwn(await denied.json(), 'access_token')).toBe(false);
}

function storedModels(file: string) {
  const db = new Database(file, { readOnly: true });
  try {
    expect(db.prepare("SELECT 1 FROM oauth_records WHERE json_type(payload, '$.jti') IS NOT NULL").get()).toBeUndefined();
    return db.prepare('SELECT DISTINCT model FROM oauth_records ORDER BY model').all().map(row => row.model);
  } finally {
    db.close();
  }
}

test('restart preserves OAuth tokens and consumed history but never pending codes or interactions', async () => {
  const service = await fixture(temporaryDirectory());
  const { authorize, exchange, refresh, restart, mcp, owner, root, browser } = service;
  const first = await issued(await exchange(await authorize()));
  const connection = service.agents.list(owner)[0]!;
  const other = await issued(await exchange(await authorize('read')));
  const pending = await authorize('create');
  const interaction = await service.begin();
  const edit = { document_id: root.id, base_revision: 1, request_id: 'once', changes: { title: 'Atlas 2' } };
  expect(await (await mcp(first.access_token, 'prism_update_document', edit)).text()).toContain('accepted');

  await restart();
  expect((await browser('/api/v1/agents')).status).toBe(200);
  expect((await browser(interaction)).status).toBe(400);
  expect((await exchange(pending)).status).toBe(400);
  expect(await (await mcp(first.access_token)).text()).toContain('Atlas 2');
  const rotated = await issued(await refresh(first.refresh_token));
  expect(rotated.refresh_token === first.refresh_token).toBe(false);
  expect(rotated.access_token === first.access_token).toBe(false);
  expect(await (await mcp(rotated.access_token, 'prism_update_document', edit)).text()).toContain('accepted');
  expect(service.docs.read(owner, root.id)).toMatchObject({ version: 2, authorId: connection.id });

  await restart();
  expect((await mcp(rotated.access_token)).status).toBe(200);
  expect((await refresh(first.refresh_token)).status).toBe(400);
  expect((await mcp(rotated.access_token)).status).toBe(401);
  await restart();
  expect((await mcp(first.access_token)).status).toBe(401);
  await expectRejected(service, rotated);
  expect(service.agents.list(owner).find(item => item.id === connection.id)?.revokedAt).toBeTypeOf('number');
  expect((await mcp(other.access_token)).status).toBe(200);
  expect((await issued(await refresh(other.refresh_token))).scope).toBe(read);
});

test('persistent Web revocation and a callback change each invalidate only the intended credentials', async () => {
  const service = await fixture(temporaryDirectory());
  const { authorize, exchange, restart, mcp, post, owner } = service;
  const a = await issued(await exchange(await authorize()));
  const connection = service.agents.list(owner)[0]!;
  const b = await issued(await exchange(await authorize('read')));
  await restart();
  expect((await post('/api/v1/agents/' + connection.id + '/revoke', {})).status).toBe(200);
  await restart();
  await expectRejected(service, a);
  expect((await mcp(b.access_token)).status).toBe(200);

  await restart({ redirectUri: callback + '-other' });
  await expectRejected(service, b);
  const replacement = await issued(await exchange(await authorize('create')));
  expect(replacement.scope).toBe('prism:read prism:create');
  expect((await mcp(replacement.access_token)).status).toBe(200);
});

test('OAuth backups contain no raw credentials and a same-address restore invalidates both token types and Web login', async () => {
  const directory = temporaryDirectory();
  const service = await fixture(directory);
  const { authorize, exchange, refresh, browser, mcp, restart, owner, root } = service;
  const code = await authorize();
  const original = await issued(await exchange(code));
  const active = await issued(await refresh(original.refresh_token));
  const key = service.agents.create(owner, { name: 'Separate key', rootId: root.id }).apiKey;
  const pending = await authorize('read');
  expect((await browser('/api/v1/agents')).status).toBe(200);
  expect((await mcp(active.access_token)).status).toBe(200);
  const snapshot = backupStorage(directory);
  expect(storedModels(join(snapshot, 'snapshot.sqlite'))).toEqual(['AccessToken', 'Grant', 'RefreshToken']);
  const secrets = [code, pending, service.verifier, service.cookie, key,
    original.access_token, original.refresh_token, active.access_token, active.refresh_token];
  for (const file of [join(directory, 'prism.db'), join(directory, 'prism.db-wal'), join(snapshot, 'snapshot.sqlite')]) {
    const bytes = readFileSync(file);
    expect(bytes.length).toBeGreaterThan(0);
    // Compare booleans so assertion output never includes credential material.
    expect(secrets.some(secret => bytes.includes(secret))).toBe(false);
  }
  const restored = join(directory, 'restored');
  restoreStorage(snapshot, restored);
  expect(storedModels(join(restored, 'prism.db'))).toEqual([]);
  await restart({ data: restored });
  await expectRejected(service, active);
  expect((await mcp(key)).status).toBe(401);
  expect((await exchange(pending)).status).toBe(400);
  expect((await browser('/api/v1/agents')).status).toBe(401);
  expect(await (await browser('/api/v1/auth/session')).json()).toMatchObject({ state: 'anonymous' });
  expect(service.docs.read(owner, root.id).title).toBe('Atlas');
  await restart();
  expect((await browser('/api/v1/agents')).status).toBe(200);
  expect((await mcp(key)).status).toBe(200);
  expect((await mcp(active.access_token)).status).toBe(200);
  expect((await issued(await refresh(active.refresh_token))).scope).toBe(full);
});

test('simultaneous refreshes cannot both succeed and replay revocation survives restart', async () => {
  const service = await fixture(temporaryDirectory());
  const { authorize, exchange, refresh, restart, owner } = service;
  const first = await issued(await exchange(await authorize()));
  const results = await Promise.all([refresh(first.refresh_token), refresh(first.refresh_token)]);
  // Revocation may complete before the first request finishes issuing its replacement.
  expect(results.map(response => response.status)).toContain(400);
  expect(results.every(response => response.status === 400 || response.status === 200)).toBe(true);
  const winner = results.find(response => response.ok);
  const replacement = winner && await issued(winner);
  await restart();
  expect(service.agents.list(owner)[0]?.revokedAt).toBeTypeOf('number');
  await expectRejected(service, first);
  if (replacement) await expectRejected(service, replacement);
});

// Both limits reject a declared oversize before consuming a body. Sending the headers alone
// checks that early response over a real socket without racing the server closing a rejected upload.
function oversized(url: string, type: string, bytes: number) {
  return new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
    const req = httpRequest(url, {
      method: 'POST', agent: false, headers: { 'content-type': type, 'content-length': bytes },
      signal: AbortSignal.timeout(3000),
    }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', data => { body += data; });
      response.on('error', reject);
      response.on('end', () => {
        req.destroy();
        try { resolve({ status: response.statusCode, body: JSON.parse(body) }); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.flushHeaders();
  });
}

test('MCP and provider input limits apply independently before the raw token handler', async () => {
  const { app, origin, browser, resource, form, mcp } = await fixture();
  const large = await oversized(resource, 'application/json', 1024 * 1024 + 1);
  expect(large).toEqual({ status: 413, body: { error: 'too_large' } });
  const buffered = await app.inject({ method: 'POST', url: '/mcp', remoteAddress: '127.0.0.2',
    headers: { 'content-type': 'application/json' }, payload: JSON.stringify('x'.repeat(1024 * 1024)) });
  expect(buffered.statusCode).toBe(413);
  for (let i = 1; i < 120; i++) expect((await mcp()).status).toBe(401);
  expect((await mcp()).status).toBe(429);
  const overLimit = await oversized(origin + '/token', 'application/x-www-form-urlencoded', 56 * 1024 + 1);
  expect(overLimit).toEqual({ status: 413, body: { error: 'invalid_request' } });
  for (let i = 1; i < 90; i++) expect((await browser('/.well-known/oauth-authorization-server')).status).toBe(200);
  const limited = await form('/token', { grant_type: 'authorization_code' });
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({ error: 'limited' });
  expect((await browser('/health')).status).toBe(200);
});

test('two registered clients cannot exchange one another’s codes or refresh tokens', async () => {
  const { begin, post, browser, signIn, exchange, refresh, approve, mcp, agents, owner } =
    await fixture(undefined, [{ clientId: client, redirectUri: callback }, { clientId: 'review-b', redirectUri: callback + '-b' }]);
  signIn();
  const second = { client_id: 'review-b', redirect_uri: callback + '-b' };
  async function codeForSecond() {
    const path = await begin(second);
    expect(await (await browser(path)).json()).toMatchObject({ clientId: 'review-b', redirectUri: second.redirect_uri });
    const response = await post(path, { ...approve, name: 'B', access: 'read' });
    const redirect = await browser((await response.json()).redirect);
    const uri = new URL(redirect.headers.get('location')!);
    expect(uri.origin + uri.pathname).toBe(second.redirect_uri);
    return uri.searchParams.get('code')!;
  }
  const code = await codeForSecond();
  expect((await exchange(code, { redirect_uri: second.redirect_uri })).status).toBe(400);
  const tokens = await issued(await exchange(code, second));
  expect(tokens.scope).toBe(read);
  expect(agents.list(owner)[0]?.oauthClientId).toBe('review-b');
  expect((await refresh(tokens.refresh_token)).status).toBe(400);
  const rotated = await issued(await refresh(tokens.refresh_token, { client_id: second.client_id }));
  expect((await mcp(rotated.access_token)).status).toBe(200);
});

test('authorization code exchange and rotation require the exact resource', async () => {
  const { authorize, exchange, refresh } = await fixture();
  const code = await authorize();
  expect((await exchange(code, { resource: '' })).status).toBe(400);
  const tokens = await issued(await exchange(await authorize()));
  expect((await refresh(tokens.refresh_token, { resource: '' })).status).toBe(400);
});
