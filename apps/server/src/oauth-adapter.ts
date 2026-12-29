import { createHash } from 'node:crypto';
import { errors, type Adapter, type AdapterFactory, type AdapterPayload, type Provider } from 'oidc-provider';
import { AgentError, oauthDigest, type AgentSession } from '@prism/core';
import type { OAuthStore } from '@prism/database';
import { CloudClients } from './oauth-registration.js';

const now = () => Math.floor(Date.now() / 1000);
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// A restart invalidates unfinished browser interactions and single-use codes.
// These records contain browser secrets and never enter the persistent store.
function transient(revoke: (grantId: string) => void): Adapter {
  const entries = new Map<string, AdapterPayload>();
  function find(id: string) {
    const record = entries.get(id);
    if (record?.exp && record.exp > now()) return structuredClone(record);
    entries.delete(id);
    return undefined;
  }
  return {
    async upsert(id, payload) {
      if (!payload.exp || payload.exp <= now()) throw new errors.InvalidGrant();
      if (entries.size >= 1024) {
        for (const [key, row] of entries) if (!row.exp || row.exp <= now()) entries.delete(key);
        if (entries.size >= 1024 && !entries.has(id)) throw new Error('Too many pending authorizations');
      }
      entries.set(id, structuredClone(payload));
    },
    async find(id) { return find(id); },
    async findByUid(uid) {
      for (const [id, entry] of entries) if (entry.uid === uid) return find(id);
    },
    async findByUserCode() { return undefined; },
    async consume(id) {
      const record = entries.get(id);
      if (!record?.exp || record.exp <= now() || record.consumed) {
        if (record?.grantId) revoke(record.grantId);
        throw new errors.InvalidGrant();
      }
      record.consumed = now();
    },
    async destroy(id) { entries.delete(id); },
    async revokeByGrantId(grantId) {
      for (const [id, entry] of entries) if (entry.grantId === grantId) entries.delete(id);
    },
  };
}

type Model = 'Grant' | 'AccessToken' | 'RefreshToken';
const tokenKey = (model: 'AccessToken' | 'RefreshToken', value: string) => digest('prism:oauth:token', model, value);

// In opaque format jti IS the bearer credential. Only reconstruct it from the
// presented token on a successful lookup. Do not serialize arbitrary SDK fields.
function encode(model: Model, value: AdapterPayload, cloud: CloudClients | undefined) {
  const { kind, clientId, accountId, iat, exp, grantId, scope, gty } = value;
  if (kind !== model || !clientId || !accountId || !exp || !Number.isSafeInteger(exp) || exp <= now()
      || value.expiresWithSession || value.jkt || value['x5t#S256'] || value.attestationJkt) {
    throw new errors.InvalidGrant();
  }
  const base = { kind, clientId, accountId, iat, exp };
  if (model === 'Grant') {
    const { resources, rejected } = value as AdapterPayload & { resources?: unknown; rejected?: unknown };
    const registration = cloud?.get(clientId);
    return { data: JSON.stringify({ ...base, resources, rejected, registration }), clientId, exp,
      namespace: registration && cloud?.grantNamespace(clientId, registration) };
  }
  if (!grantId || !scope) throw new errors.InvalidGrant();
  const binding = model === 'AccessToken' ? { aud: value.aud }
    : { resource: value.resource, iiat: value.iiat, rotations: value.rotations };
  return { data: JSON.stringify({ ...base, grantId, scope, gty, ...binding }), clientId, exp };
}

export function oauthAdapter(store: OAuthStore, origin: string, clients: ReadonlyMap<string, string>,
    revokeConnection: (clientId: string, grantId: string) => void) {
  const registrations = new Map([...clients].map(([clientId, uri]) =>
    [clientId, digest('prism:oauth:v1', origin, clientId, uri)]));
  const grantKey = (clientId: string, id: string) => oauthDigest(clientId, id);
  function revoke(grantId: string) {
    for (const [clientId, namespace] of registrations) {
      revokeConnection(clientId, grantId);
      store.revoke(namespace, grantKey(clientId, grantId));
    }
  }
  store.prune(now());
  const cloud = origin.startsWith('https://') ? new CloudClients(origin, registrations, store) : undefined;
  let nextPrune = now() + 60;
  const adapter: AdapterFactory = model => {
    if (model === 'Client' && cloud) return {
      ...transient(revoke),
      async find(id) { return cloud.find(id); },
    };
    if (model !== 'Grant' && model !== 'AccessToken' && model !== 'RefreshToken') return transient(revoke);
    const key = (clientId: string, id: string) => model === 'Grant'
      ? grantKey(clientId, id) : tokenKey(model, id);
    function lookup(id: string) {
      for (const [clientId, namespace] of registrations) {
        const hash = key(clientId, id);
        const record = store.find(namespace, model, hash, now());
        if (!record) continue;
        const payload: AdapterPayload = JSON.parse(record.payload);
        if (payload.clientId !== clientId || payload.kind !== model) throw new errors.InvalidGrant();
        return { namespace, hash, payload: {
          ...payload, jti: id, ...(record.consumedAt !== null && { consumed: record.consumedAt }),
        } };
      }
    }
    return {
      async upsert(id, payload) {
        const record = encode(model, payload, cloud);
        const { data, clientId, exp } = record;
        const namespace = record.namespace ?? registrations.get(clientId);
        if (!namespace) throw new errors.InvalidGrant();
        if (now() >= nextPrune) {
          store.prune(now());
          nextPrune = now() + 60;
        }
        const grantId = model === 'Grant' ? id : payload.grantId!;
        store.put(namespace, model, key(clientId, id), data, grantKey(clientId, grantId), exp);
      },
      async find(id) { return lookup(id)?.payload; },
      async findByUid() { return undefined; },
      async findByUserCode() { return undefined; },
      async consume(id) {
        const row = lookup(id);
        // A concurrent request can pass the provider's earlier read before the first consumes.
        if (!row || !store.consume(row.namespace, model, row.hash, now())) {
          if (row?.payload.grantId) revoke(row.payload.grantId);
          throw new errors.InvalidGrant();
        }
      },
      async destroy(id) {
        const row = lookup(id);
        if (row) store.destroy(row.namespace, model, row.hash);
      },
      async revokeByGrantId(grantId) {
        for (const [clientId, namespace] of registrations) store.revoke(namespace, grantKey(clientId, grantId));
      },
    };
  };
  // The provider authenticates the bearer once. Bind subsequent synchronous
  // checks to that exact token, including inside an existing write transaction.
  function bind(session: AgentSession, bearer: string, Grant: Provider['Grant'], expected: {
    clientId: string; accountId: string; grantId: string; audience: string; scopes: string[];
  }): AgentSession {
    const namespace = registrations.get(expected.clientId);
    if (!namespace) throw new AgentError('unauthorized');
    const accessKey = tokenKey('AccessToken', bearer);
    const authorization = grantKey(expected.clientId, expected.grantId);
    const live = (kind: 'AccessToken' | 'Grant', key: string, at: number): AdapterPayload => {
      const row = store.find(namespace, kind, key, at);
      if (!row || row.consumedAt !== null) throw new AgentError('unauthorized');
      const value: AdapterPayload = JSON.parse(row.payload);
      if (value.kind !== kind || value.clientId !== expected.clientId || value.accountId !== expected.accountId
          || !value.exp || !Number.isSafeInteger(value.exp) || value.exp <= at) throw new AgentError('unauthorized');
      return value;
    };
    return {
      authorize() {
        const at = now();
        const access = live('AccessToken', accessKey, at);
        const grant = live('Grant', authorization, at);
        if (access.aud !== expected.audience || access.grantId !== expected.grantId || !access.scope) {
          throw new AgentError('unauthorized');
        }
        // The grant may be broader than this particular access token. The SDK
        // subtracts rejected scopes, independently of order and refresh rotation.
        const issued = new Set(access.scope.split(' '));
        const allowed = new Set(new Grant(grant).getResourceScope(expected.audience).split(' '));
        if (expected.scopes.some(scope => !issued.has(scope) || !allowed.has(scope))) throw new AgentError('unauthorized');
        return session.authorize();
      },
    };
  }
  return { adapter, bind, cloud };
}
