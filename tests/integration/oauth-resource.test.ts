import { randomUUID } from 'node:crypto';
import { expect, onTestFinished, test, vi } from 'vitest';
import { Agents, Documents, OwnerAuth, type AgentSession } from '../../packages/core/dist/index.js';
import { openMemoryStorage } from '../../packages/database/src/index.js';
import { createOAuthResource } from '../../packages/mcp/src/index.js';

const origin = 'http://127.0.0.1:8789';
const audience = origin + '/mcp';
const read = 'prism:read';
const create = 'prism:create';
const write = 'prism:write';
const header = 'Bearer synthetic';

function claims() {
  const grant: ReturnType<AgentSession['authorize']> = {
    id: 'writer', name: 'Atlas bot', access: 'write', owner: 'owner', revokedAt: null, oauthClientId: 'app',
  };
  return {
    clientId: 'app', audience, expiresAt: Math.floor(Date.now() / 1000) + 300,
    scopes: [read, create, write], session: { authorize: () => grant },
  };
}

async function challenge(result: AgentSession | Response, status: 401 | 403) {
  if (!(result instanceof Response)) throw new Error('Expected an OAuth challenge');
  expect(result.status).toBe(status);
  const auth = result.headers.get('www-authenticate');
  expect(auth).toContain('resource_metadata="' + origin + '/.well-known/oauth-protected-resource/mcp"');
  expect(auth).toContain('scope="prism:read"');
  expect(await result.json()).toMatchObject({ error: status === 401 ? 'invalid_token' : 'insufficient_scope' });
}

function authorized(result: AgentSession | Response) {
  if (result instanceof Response) throw new Error('Expected an Agent session');
  return result;
}

test('MCP resource discovery is bound to the configured origin and rejects ambiguous bearer headers', async () => {
  const resolve = vi.fn(async () => undefined);
  const { authenticate, metadata } = createOAuthResource(origin, resolve);
  expect(metadata).toMatchObject({
    resource: audience, authorization_servers: [origin], scopes_supported: [read, create, write],
  });
  for (const invalid of ['http://remote.example.invalid', origin + '/other', origin + '?x=1']) {
    expect(() => createOAuthResource(invalid, resolve)).toThrow();
  }
  for (const malformed of [undefined, '', 'Basic token', 'Bearer ', header + ' extra', header + ',other', header + '\n']) {
    await challenge(await authenticate(malformed), 401);
  }
  expect(resolve).not.toHaveBeenCalled();
  await challenge(await authenticate(header), 401);
  expect(resolve).toHaveBeenCalledExactlyOnceWith('synthetic');
});

test('MCP requires exact token audience, integer expiry and the read scope, and hides resolver failures', async () => {
  const valid = claims();
  const attempt = (overrides: Partial<typeof valid>) =>
    createOAuthResource(origin, async () => ({ ...valid, ...overrides })).authenticate(header);
  for (const resource of [origin, audience + '/', audience + '#other', 'https://other.example.invalid/mcp']) {
    await challenge(await attempt({ audience: resource }), 401);
  }
  for (const expiresAt of [0, Number.NaN, Infinity, valid.expiresAt + 0.5]) {
    await challenge(await attempt({ expiresAt }), 401);
  }
  await challenge(await attempt({ scopes: [create, write, 'prism:reader'] }), 403);
  const failed = await createOAuthResource(origin, async token => {
    throw new Error('private failure ' + token);
  }).authenticate(header);
  if (!(failed instanceof Response)) throw new Error('Expected a service failure');
  expect(failed.status).toBe(503);
  expect(failed.headers.has('www-authenticate')).toBe(false);
  expect(await failed.json()).toEqual({ error: 'unavailable' });
});

test('OAuth scopes cap each session independently and recheck live access and expiry', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  onTestFinished(() => { now.mockRestore(); });
  const valid = claims();
  const grant = valid.session.authorize();
  const variants = [[read], [read, write], [read, create], [read, create, write]];
  const { authenticate } = createOAuthResource(origin, async token => ({ ...valid, scopes: variants[Number(token)]! }));
  const sessions = await Promise.all(variants.map(async (_, i) => authorized(await authenticate('bearer ' + i))));
  const access = () => sessions.map(session => session.authorize().access);
  expect(access()).toEqual(['read', 'read', 'create', 'write']);
  grant.access = 'create';
  expect(access()).toEqual(['read', 'read', 'create', 'create']);
  grant.access = 'read';
  expect(access()).toEqual(['read', 'read', 'read', 'read']);
  now.mockReturnValue(valid.expiresAt * 1000);
  expect(access).toThrow('unauthorized');
  await challenge(await authenticate('Bearer 3'), 401);
});

test('OAuth rejects a different client at authentication and on every subsequent use', async () => {
  const valid = claims();
  const { authenticate } = createOAuthResource(origin, async () => valid);
  const scoped = authorized(await authenticate(header));
  valid.session.authorize().oauthClientId = 'another-app';
  expect(() => scoped.authorize()).toThrow('unauthorized');
  await challenge(await authenticate(header), 401);
});

test('OAuth sessions enforce the connection subtree, authorship and revocation inside a retried write', async () => {
  const storage = openMemoryStorage();
  onTestFinished(() => storage.close());
  const auth = new OwnerAuth(storage.auth);
  await auth.authenticate('setup', { code: auth.issueCode('setup'), username: 'owner', password: randomUUID() });
  const owner = storage.auth.owner()!.id;
  const docs = new Documents(storage.documents);
  const agents = new Agents(storage.agents);
  const parent = docs.write(owner, null, { title: 'Private', baseVersion: 0, requestId: randomUUID() });
  const root = docs.write(owner, null, { title: 'Atlas', parentId: parent.id, baseVersion: 0, requestId: randomUUID() });
  const inputGrant = { rootId: root.id, access: 'write', name: 'Agent' };
  const key = agents.create(owner, inputGrant);
  const wrong = createOAuthResource(origin, async () => ({ ...claims(), session: agents.authenticate(key.apiKey) }));
  await challenge(await wrong.authenticate(header), 401);
  const grantId = randomUUID();
  const grant = agents.approveOAuth(owner, inputGrant, 'app', grantId);
  const session = agents.authenticateOAuth('app', grantId, owner);
  const { authenticate } = createOAuthResource(origin, async () => ({ ...claims(), session, scopes: [read, create] }));
  const scoped = authorized(await authenticate(header));
  expect(() => docs.read(scoped, parent.id)).toThrow('missing');
  expect(() => docs.write(scoped, root.id, { requestId: randomUUID(), baseVersion: 1, append: 'no' })).toThrow('forbidden');
  const input = { title: 'Review', parentId: root.id, baseVersion: 0, requestId: randomUUID() };
  const result = docs.write(scoped, null, input);
  expect(result.authorId).toBe(grant.id);
  expect(docs.write(scoped, null, input)).toEqual(result);
  function change(id: string, setting: 'none' | 'read' | 'write') {
    const { baseVersion, treeVersion } = docs.tree.permissions(owner, id);
    docs.tree.apply(owner, id, 'permissions', { baseVersion, treeVersion, requestId: randomUUID(), agentId: grant.id, setting });
  }
  change(root.id, 'read');
  expect(() => docs.write(scoped, null, input)).toThrow('forbidden');
  change(root.id, 'none');
  expect(docs.list(scoped, {}).items).toEqual([]);
  expect(docs.list(agents.authenticate(key.apiKey), {}).items[0]?.id).toBe(root.id);
  change(result.id, 'write');
  expect(docs.list(scoped, {}).items).toMatchObject([{ id: result.id, parentId: null, access: 'create' }]);
  expect(() => docs.write(scoped, result.id, { requestId: randomUUID(), baseVersion: 1, append: 'no' })).toThrow('forbidden');
  expect(() => docs.write(scoped, null, input)).toThrow('missing');
  agents.revoke(owner, grant.id);
  expect(() => docs.write(scoped, null, input)).toThrow('unauthorized');
  await challenge(await authenticate(header), 401);
});
