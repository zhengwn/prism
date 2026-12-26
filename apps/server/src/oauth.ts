import { generateKeyPairSync, randomBytes } from 'node:crypto';
import Provider, { errors } from 'oidc-provider';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { agentAccess, type AgentAccess, type OAuthPrompt, type OAuthRedirect } from '@prism/contracts';
import { AgentError, type Agents, type AgentSession, type AuthStore } from '@prism/core';
import { createOAuthResource } from '@prism/mcp';
import type { OAuthStore } from '@prism/database';
import { oauthAdapter } from './oauth-adapter.js';

const scopes = ['prism:read', 'prism:create', 'prism:write'];
const interactionPath = '/api/v1/oauth/:uid';
type Interaction = { Params: { uid: string } };

function requestedAccess(scope: unknown): AgentAccess {
  if (typeof scope !== 'string') throw new AgentError('invalid');
  const requested = new Set(scope.split(' '));
  const level = requested.size - 1;
  if (!agentAccess[level] || !scopes.slice(0, level + 1).every(s => requested.has(s))) {
    throw new AgentError('invalid');
  }
  return agentAccess[level];
}

function authorizationServer(origin: string, clients: ReadonlyMap<string, string>, agents: Agents,
    auth: AuthStore, store: OAuthStore) {
  const resource = origin + '/mcp';
  function revokeConnection(clientId: string, grantId: string) {
    const owner = auth.owner()?.id;
    if (!owner) return;
    try {
      const session = agents.authenticateOAuth(clientId, grantId, owner);
      agents.revoke(owner, session.authorize().id);
    } catch (error) {
      if (!(error instanceof AgentError)) throw error;
    }
  }
  const secure = origin.startsWith('https://');
  // Only the browser flow uses per-process signing material. OAuth access and refresh tokens are opaque.
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { adapter, bind } = oauthAdapter(store, origin, clients, revokeConnection);
  const provider = new Provider(origin, {
    adapter,
    clients: [...clients].map(([clientId, redirectUri]) => ({
      client_id: clientId, redirect_uris: [redirectUri], response_types: ['code'],
      grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none',
    })),
    jwks: { keys: [privateKey.export({ format: 'jwk' })] },
    cookies: {
      keys: [randomBytes(32).toString('base64url')],
      names: { session: 'prism_op', interaction: 'prism_interaction', resume: 'prism_resume' },
      // Cookies are shared across ports. Keep all credential paths disjoint from the callback.
      short: { path: '/api/v1/oauth', secure, httpOnly: true, signed: true, sameSite: 'lax' },
      long: { path: '/auth', secure, httpOnly: true, signed: true, sameSite: 'lax' },
    },
    clockTolerance: 0, responseTypes: ['code'], clientAuthMethods: ['none'],
    pkce: { required: () => true },
    features: {
      devInteractions: { enabled: false }, userinfo: { enabled: false }, dPoP: { enabled: false },
      rpInitiatedLogout: { enabled: false }, pushedAuthorizationRequests: { enabled: false },
      revocation: { enabled: true },
      resourceIndicators: {
        enabled: true,
        getResourceServerInfo(_ctx, indicator) {
          if (indicator !== resource) throw new errors.InvalidTarget();
          return { scope: scopes.join(' '), audience: resource, accessTokenFormat: 'opaque', accessTokenTTL: 600 };
        },
      },
    },
    ttl: { AuthorizationCode: 60, Interaction: 300, AccessToken: 600, RefreshToken: 86400, Grant: 86400, Session: 600 },
    issueRefreshToken: () => true, rotateRefreshToken: true, expiresWithSession: () => false,
    revokeGrantPolicy: () => true,
    interactions: { url: (_ctx, interaction) => '/#oauth/' + interaction.uid },
    // An existing browser login never implies consent to a new connection.
    loadExistingGrant: ctx => {
      const id = ctx.oidc.result?.consent?.grantId;
      return id ? ctx.oidc.provider.Grant.find(id) : undefined;
    },
    findAccount(ctx, id, token) {
      if (auth.owner()?.id !== id) return undefined;
      if (token) {
        if (!token.clientId || !token.grantId || ctx.oidc.params?.resource !== resource) return undefined;
        try { agents.authenticateOAuth(token.clientId, token.grantId, id); }
        catch (error) {
          if (error instanceof AgentError) return undefined;
          throw error;
        }
      }
      return { accountId: id, claims: () => ({ sub: id }) };
    },
    renderError(ctx, out) {
      ctx.body = { error: out.error };
    },
  });
  provider.proxy = secure;
  provider.silent = true;
  provider.on('grant.revoked', (ctx, grantId) => {
    if (ctx.oidc.client) revokeConnection(ctx.oidc.client.clientId, grantId);
  });

  const mcp = createOAuthResource(origin, async value => {
    const token = await provider.AccessToken.find(value);
    if (!token?.exp || !token.clientId || !clients.has(token.clientId)
        || typeof token.aud !== 'string' || token.isSenderConstrained()) return undefined;
    const grant = await provider.Grant.find(token.grantId);
    if (!grant?.exp || token.accountId !== grant.accountId || token.clientId !== grant.clientId) return undefined;
    const claims = { clientId: token.clientId, audience: token.aud, scopes: [...token.scopes] };
    const session = agents.authenticateOAuth(token.clientId, token.grantId, token.accountId);
    return { ...claims, expiresAt: Math.min(token.exp, grant.exp),
      session: bind(session, value, provider.Grant, { ...claims, grantId: token.grantId, accountId: token.accountId }) };
  });
  const metadata = {
    issuer: origin, authorization_endpoint: origin + '/auth', token_endpoint: origin + '/token',
    revocation_endpoint: origin + '/token/revocation', scopes_supported: scopes,
    response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  };
  return { provider, handle: provider.callback(), mcp, metadata, resource };
}

export function registerOAuth(app: FastifyInstance, agents: Agents, auth: AuthStore, store: OAuthStore,
    clients: ReadonlyMap<string, string>, httpsOrigin?: string) {
  let server: ReturnType<typeof authorizationServer> | undefined;
  function current() {
    const bound = app.server.address();
    if (!bound || typeof bound === 'string' || bound.address !== '127.0.0.1') throw new Error('Loopback required');
    return server ??= authorizationServer(httpsOrigin ?? 'http://127.0.0.1:' + bound.port, clients, agents, auth, store);
  }

  function trusted(request: FastifyRequest) {
    if (httpsOrigin) return request.protocol === 'https' && request.headers.host === new URL(httpsOrigin).host;
    const address = app.server.address();
    return address && typeof address !== 'string' && address.address === '127.0.0.1'
      && request.ip === '127.0.0.1' && request.headers.host === '127.0.0.1:' + address.port;
  }

  const pending = new Set<string>();
  app.register(async api => {
    api.setErrorHandler((error, _request, reply) => {
      if (error instanceof AgentError || error instanceof errors.OIDCProviderError) {
        return reply.code(400).send({ error: 'invalid_request' });
      }
      const status = error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
      if (status === 429) return reply.code(429).send({ error: 'limited' });
      if (status >= 400 && status < 500) return reply.code(400).send({ error: 'invalid_request' });
      return reply.code(503).send({ error: 'unavailable' });
    });
    api.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
      if (!trusted(request)) return reply.code(403).send({ error: 'forbidden' });
    });
    // Install the limiter before the provider takes over the raw request stream.
    await api.register(rateLimit, { global: false, max: 90, timeWindow: 60_000 });
    api.addHook('onRequest', api.rateLimit());
    api.get('/.well-known/oauth-protected-resource/mcp', async () => current().mcp.metadata);
    api.get('/.well-known/oauth-authorization-server', async () => current().metadata);

    for (const url of ['/auth', '/auth/:uid', '/token', '/token/revocation']) {
      const post = url.startsWith('/token');
      api.route({
        url, method: post ? 'POST' : 'GET', exposeHeadRoute: false,
        async onRequest(request, reply) {
          const { handle, resource, metadata } = current();
          if (post && Number(request.headers['content-length']) > 56 * 1024) {
            return reply.code(413).send({ error: 'invalid_request' });
          }
          if (request.headers.dpop !== undefined ||
              (post && (request.url !== url || (request.headers.origin && request.headers.origin !== metadata.issuer)))) {
            return reply.code(400).send({ error: 'invalid_request' });
          }
          if (url === '/auth') {
            const query = new URL(request.url, metadata.issuer).searchParams;
            const clientId = query.get('client_id');
            if (query.has('dpop_jkt') || !clientId || !clients.has(clientId) || query.get('redirect_uri') !== clients.get(clientId)
                || query.getAll('resource').length !== 1 || query.get('resource') !== resource
                || (query.has('response_mode') && query.get('response_mode') !== 'query')) {
              return reply.code(400).send({ error: 'invalid_request' });
            }
            requestedAccess(query.get('scope'));
          }
          // Let the provider consume the original form body and validate PKCE before Fastify parses it.
          reply.raw.setHeader('Referrer-Policy', 'no-referrer');
          reply.raw.setHeader('Cache-Control', 'no-store');
          reply.raw.setHeader('X-Frame-Options', 'DENY');
          reply.raw.setHeader('X-Content-Type-Options', 'nosniff');
          reply.hijack();
          await handle(request.raw, reply.raw);
        },
        async handler(_request, reply) { return reply.code(503).send({ error: 'unavailable' }); },
      });
    }

    async function details(request: FastifyRequest<Interaction>, response: Parameters<Provider['interactionDetails']>[1]): Promise<OAuthPrompt> {
      const { provider, resource } = current();
      const interaction = await provider.interactionDetails(request.raw, response);
      const { params, result, uid } = interaction;
      const clientId = params.client_id;
      const redirectUri = typeof clientId === 'string' ? clients.get(clientId) : undefined;
      if (uid !== request.params.uid || result || typeof clientId !== 'string' || !redirectUri
          || params.redirect_uri !== redirectUri || params.resource !== resource) throw new AgentError('invalid');
      return { clientId, redirectUri, maxAccess: requestedAccess(params.scope) };
    }
    api.get<Interaction>(interactionPath, async (request, reply) => details(request, reply.raw));
    api.post<Interaction>(interactionPath, { bodyLimit: 4096 }, async (request, reply): Promise<OAuthRedirect> => {
      const uid = request.params.uid;
      if (!request.ownerId || pending.has(uid)) throw new AgentError('invalid');
      const owner = request.ownerId;
      pending.add(uid);
      try {
        const { maxAccess, clientId } = await details(request, reply.raw);
        const input = request.body;
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AgentError('invalid');
        const { approve, ...fields } = input as Record<string, unknown>;
        const { provider, resource } = current();
        if (approve === false && !Object.keys(fields).length) {
          const redirect = await provider.interactionResult(request.raw, reply.raw, { error: 'access_denied' });
          return { redirect };
        }
        const access = agentAccess.find(mode => mode === fields.access);
        if (approve !== true || !access || agentAccess.indexOf(access) > agentAccess.indexOf(maxAccess)) {
          throw new AgentError('invalid');
        }
        const grant = new provider.Grant({ accountId: owner, clientId });
        const allowed = agentAccess.indexOf(access) + 1;
        grant.addResourceScope(resource, scopes.slice(0, allowed));
        if (access !== maxAccess) grant.rejectResourceScope(resource, scopes.slice(allowed, agentAccess.indexOf(maxAccess) + 1));
        const grantId = await grant.save();
        let connection;
        try {
          connection = agents.approveOAuth(owner, fields, clientId, grantId);
          const redirect = await provider.interactionResult(request.raw, reply.raw, {
            login: { accountId: owner, remember: false }, consent: { grantId },
          }, { mergeWithLastSubmission: false });
          return { redirect };
        } catch (error) {
          if (connection) agents.revoke(owner, connection.id);
          await grant.destroy();
          throw error;
        }
      } finally {
        pending.delete(uid);
      }
    });
  });
  return {
    async authenticate(request: FastifyRequest): Promise<AgentSession | Response> {
      if (!trusted(request)) return Response.json({ error: 'forbidden' }, { status: 403 });
      return current().mcp.authenticate(request.headers.authorization);
    },
  };
}
