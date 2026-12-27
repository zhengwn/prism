import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { agentAccess, type AgentAccess, type AgentConnection, type IssuedKey } from '@prism/contracts';

export type AgentGrant = Pick<AgentConnection, 'id' | 'name' | 'access' | 'suggestOnly' | 'oauthClientId' | 'revokedAt'> & { owner: string };
export type AgentSession = { authorize(): AgentGrant };

export function cappedAccess(level: AgentAccess, cap: AgentAccess) {
  return agentAccess.indexOf(level) > agentAccess.indexOf(cap) ? cap : level;
}

export interface AgentStore {
  transaction<T>(work: () => T): T;
  list(owner: string): AgentConnection[];
  grant(digest: string): AgentGrant | undefined;
  create(owner: string, id: string, root: string, name: string, access: AgentAccess,
    digest: string, now: number, oauthClientId: string | null, suggestOnly?: boolean): AgentConnection | undefined;
  replace(owner: string, id: string, digest: string | null, revokedAt: number | null): AgentConnection | undefined;
}

export class AgentError extends Error {
  constructor(readonly reason: 'invalid' | 'missing' | 'unauthorized' | 'forbidden') {
    super(reason);
  }
}

const issue = () => 'prism_' + randomBytes(32).toString('base64url');
const digest = (key: string) => createHash('sha256').update(key).digest('hex');

export function oauthDigest(clientId: string, grantId: string, error: 'invalid' | 'unauthorized' = 'invalid') {
  if ([clientId, grantId].some(id => typeof id !== 'string' || !id.trim() || /[\p{Cc}\p{Cs}]/u.test(id))) {
    throw new AgentError(error);
  }
  // Separate provider grants from API keys and encode both opaque IDs without delimiter ambiguity.
  return digest(JSON.stringify(['prism:oauth:grant', clientId, grantId]));
}

export class Agents {
  constructor(private readonly store: AgentStore) {}

  list(owner: string) {
    return this.store.list(owner);
  }

  private connect(owner: string, input: unknown, hash: string, oauthClientId: string | null) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some(k => !['name', 'rootId', 'access'].includes(k))) throw new AgentError('invalid');
    const { name, rootId, access = 'read' } = input as Record<string, unknown>;
    const suggestOnly = oauthClientId === null && access === 'suggest';
    const permission = suggestOnly ? 'read' : agentAccess.find(mode => mode === access);
    if (!permission || typeof rootId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(rootId)
        || typeof name !== 'string' || !name.trim() || name.length > 64 || /[\p{Cc}\p{Cs}]/u.test(name)) {
      throw new AgentError('invalid');
    }
    const connection = this.store.transaction(() => {
      if (oauthClientId !== null && this.store.grant(hash)) throw new AgentError('invalid');
      return this.store.create(owner, randomUUID(), rootId, name.trim(), permission, hash, Date.now(), oauthClientId, suggestOnly);
    });
    if (!connection) throw new AgentError('missing');
    return connection;
  }

  create(owner: string, input: unknown): IssuedKey {
    const apiKey = issue();
    return { connection: this.connect(owner, input, digest(apiKey), null), apiKey };
  }

  approveOAuth(owner: string, input: unknown, clientId: string, grantId: string): AgentConnection {
    return this.connect(owner, input, oauthDigest(clientId, grantId, 'invalid'), clientId);
  }

  rotate(owner: string, id: string): IssuedKey {
    const apiKey = issue();
    const connection = this.store.transaction(() => this.store.replace(owner, id, digest(apiKey), null));
    if (!connection) throw new AgentError('missing');
    return { connection, apiKey };
  }

  revoke(owner: string, id: string) {
    const connection = this.store.transaction(() => this.store.replace(owner, id, null, Date.now()));
    if (!connection) throw new AgentError('missing');
    return connection;
  }

  authenticate(key: string): AgentSession {
    if (!/^prism_[A-Za-z0-9_-]{43}$/.test(key)) throw new AgentError('unauthorized');
    return this.session(digest(key));
  }

  authenticateOAuth(clientId: string, grantId: string, owner: string): AgentSession {
    return this.session(oauthDigest(clientId, grantId, 'unauthorized'), { owner, clientId });
  }

  private session(hash: string, oauth?: { owner: string; clientId: string }): AgentSession {
    const authorize = (id?: string) => {
      const grant = this.store.grant(hash);
      if (!grant || grant.revokedAt !== null || grant.oauthClientId !== oauth?.clientId
          || (oauth && grant.owner !== oauth.owner) || (id !== undefined && grant.id !== id)) {
        throw new AgentError('unauthorized');
      }
      return grant;
    };
    const { id } = authorize();
    return { authorize: () => authorize(id) };
  }
}
