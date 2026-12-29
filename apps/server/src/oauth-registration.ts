import { createHash, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { ClientMetadata } from 'oidc-provider';
import { oauthDigest } from '@prism/core';
import type { OAuthStore } from '@prism/database';

export const oauthScopes = ['prism:read', 'prism:create', 'prism:write'];

type Registered = { redirects: string[]; refresh: boolean; scope: string };
type Client = { registration: Registered; expires: number };

function cloudCallback(value: unknown, issuer: string): value is string {
  if (typeof value !== 'string' || value.length > 1024 || /[?#*\\]/u.test(value)) return false;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.href !== value || url.username || url.password || url.port === '0') return false;
  // Never send a code back to Prism, even on a different port. Hosts are displayed
  // as ASCII to the owner. No DNS lookup or fetch of untrusted metadata occurs.
  const host = url.hostname;
  return !isIP(host) && host !== issuer && host.includes('.') && host.length <= 253
    && !/\.(?:localhost|local)$/.test(host)
    && host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part));
}

function callbacks(input: unknown, issuer: string): input is string[] {
  return Array.isArray(input) && input.length >= 1 && input.length <= 4 && new Set(input).size === input.length
    && input.every(uri => cloudCallback(uri, issuer));
}

function validScope(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const requested = value.split(' ');
  return requested.length <= oauthScopes.length && oauthScopes.slice(0, requested.length).every(s => requested.includes(s));
}

function metadata(clientId: string, registration: Registered): ClientMetadata {
  return {
    client_id: clientId, redirect_uris: registration.redirects, token_endpoint_auth_method: 'none',
    response_types: ['code'], grant_types: registration.refresh ? ['authorization_code', 'refresh_token'] : ['authorization_code'],
  };
}

function namespace(origin: string, id: string, registration: Registered) {
  return createHash('sha256').update(JSON.stringify([
    'prism:oauth:dynamic:v1', origin, id, registration.redirects, registration.refresh, registration.scope,
  ])).digest('hex');
}

// Only authenticated owner consent promotes a registration to the durable Grant.
// Untrusted sign-ups never write to SQLite or enter token lookup's namespace loop.
export class CloudClients {
  private readonly pending = new Map<string, Client>();
  private readonly approved = new Map<string, Client>();
  private readonly host: string;

  constructor(private readonly origin: string, private readonly namespaces: Map<string, string>, private readonly store: OAuthStore) {
    this.host = new URL(origin).hostname;
    for (const row of store.registeredClients(this.now())) {
      const { clientId, registration: reg } = JSON.parse(row.payload) as { clientId: string; registration: Registered };
      if (!/^dcr_[0-9a-f-]{36}$/.test(clientId) || !callbacks(reg.redirects, this.host)
          || typeof reg.refresh !== 'boolean' || !validScope(reg.scope)
          || namespace(origin, clientId, reg) !== row.namespace) continue;
      if (namespaces.has(clientId) && !this.approved.has(clientId)) continue;
      this.approve(clientId, reg, row.expiresAt);
    }
  }

  private now() { return Math.floor(Date.now() / 1000); }

  private prune() {
    const now = this.now();
    for (const [id, entry] of this.pending) if (entry.expires <= now) this.pending.delete(id);
    for (const [id, entry] of this.approved) {
      if (entry.expires > now) continue;
      this.approved.delete(id);
      this.namespaces.delete(id);
    }
  }

  register(body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'invalid_client_metadata' } as const;
    const input = body as Record<string, unknown>;
    const redirects = input.redirect_uris;
    if (!callbacks(redirects, this.host)) return { error: 'invalid_redirect_uri' } as const;
    const { grant_types: grants = ['authorization_code'], response_types: types = ['code'],
      scope = oauthScopes.join(' '), token_endpoint_auth_method: method = 'none' } = input;
    if (method !== 'none' || !validScope(scope) || !Array.isArray(types) || types.length !== 1 || types[0] !== 'code'
        || !Array.isArray(grants) || !grants.includes('authorization_code') || grants.length > 2
        || (grants.length === 2 && !grants.includes('refresh_token'))
        || 'client_id' in input || 'client_secret' in input || 'software_statement' in input) {
      return { error: 'invalid_client_metadata' } as const;
    }
    this.prune();
    if (this.pending.size >= 256) return { error: 'temporarily_unavailable' } as const;
    const id = 'dcr_' + randomUUID();
    const issued = this.now();
    const registration = { redirects, refresh: grants.includes('refresh_token'), scope };
    this.pending.set(id, { registration, expires: issued + 1800 });
    // Prism scopes belong to the resource, not the provider's OpenID client scope.
    return { ...metadata(id, registration), scope, client_id_issued_at: issued };
  }

  get(id: string) {
    const entry = this.pending.get(id) ?? this.approved.get(id);
    return entry && entry.expires > this.now() ? entry.registration : undefined;
  }

  find(id: string) {
    const registration = this.get(id);
    return registration && metadata(id, registration);
  }

  grantNamespace(id: string, registration: Registered) {
    return namespace(this.origin, id, registration);
  }

  discardGrant(id: string, registration: Registered, grantId: string) {
    this.store.revoke(this.grantNamespace(id, registration), oauthDigest(id, grantId));
  }

  approve(id: string, registration: Registered, expires: number) {
    this.pending.delete(id);
    const previous = this.approved.get(id);
    if (previous && previous.expires >= expires) return;
    this.namespaces.set(id, this.grantNamespace(id, registration));
    this.approved.set(id, { registration, expires });
  }
}
