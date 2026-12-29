import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import type { OwnerSetup, Session } from '@prism/contracts';
import { sessionLifetime, type OwnerAuth } from '@prism/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';

const cookieOptions = { path: '/api', httpOnly: true, sameSite: 'strict' } as const;
const prefix = '/api/v1/auth/';
const actions = ['login', 'setup', 'recover'] as const;
const publicPaths = new Set([...actions, 'session', 'logout'].map(action => prefix + action));

export function trustedOrigin(request: FastifyRequest, httpsOrigin?: string) {
  const { host, origin } = request.headers;
  if (!host || (!httpsOrigin && !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host))) return false;
  const site = request.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return origin === undefined || origin === (httpsOrigin ?? request.protocol + '://' + host);
}

function webRequest(request: FastifyRequest, httpsOrigin?: string) {
  if (!trustedOrigin(request, httpsOrigin)) return false;
  if (request.method === 'GET' || request.method === 'HEAD') return true;
  return Boolean(request.headers.origin) && request.headers['x-prism-request'] === 'web';
}

type AuthOptions = {
  temporary: boolean;
  mcp: boolean;
  httpsOrigin: string | undefined;
  ownerSetup: OwnerSetup | undefined;
};

export function registerAuth(app: FastifyInstance, auth: OwnerAuth, options: AuthOptions) {
  const { temporary, mcp, httpsOrigin, ownerSetup } = options;
  // Browsers share cookies across ports on the same host.
  const name = temporary
    ? (mcp ? 'prism_agent_test_session' : 'prism_test_session')
    : httpsOrigin ? '__Secure-prism_session' : 'prism_session';
  const present = (session: Session, request: FastifyRequest): Session => ({
    ...session, ...(temporary && { temporary: true }),
    // The Ubuntu wizard matches the bare session JSON exactly. Only the Web form needs a command hint.
    ...(!temporary && ownerSetup && session.state !== 'authenticated' && request.headers['x-prism-request'] === 'web'
      && { ownerSetup }),
    ...(mcp && session.state === 'authenticated' && (httpsOrigin ? { gatewayMcp: true } : { localMcp: true })),
  });
  app.register(cookie);
  app.decorateRequest('ownerId', null);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Frame-Options', 'DENY').header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer');
    if (!request.url.startsWith('/api/') && !request.routeOptions.url?.startsWith('/api/')) return;
    reply.header('Cache-Control', 'no-store');
    if (!webRequest(request, httpsOrigin)) return reply.code(403).send({ error: 'forbidden' });
  });
  // Every registered API route is private unless it is an explicit authentication endpoint.
  app.addHook('preHandler', async (request, reply) => {
    const route = request.routeOptions.url;
    if (!route?.startsWith('/api/') || publicPaths.has(route)) return;
    const identity = auth.current(request.cookies[name]);
    if (!identity) return reply.code(401).send({ error: 'unauthorized' });
    request.ownerId = identity.id;
  });

  app.register(async api => {
    api.setErrorHandler((error, _request, reply) => {
      const status = error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
      if (status === 429) return reply.code(429).send({ error: 'limited' });
      if (status >= 400 && status < 500) return reply.code(400).send({ error: 'invalid' });
      return reply.code(503).send({ error: 'unavailable' });
    });
    await api.register(rateLimit, { global: false });
    api.get(prefix + 'session', async request => present(auth.status(request.cookies[name]), request));
    for (const action of actions) {
      api.post(prefix + action, {
        bodyLimit: 4096,
        config: { rateLimit: { max: 5, timeWindow: 60_000 } },
      }, async (request, reply) => {
        const result = await auth.authenticate(action, request.body, request.cookies[name]);
        if (typeof result === 'string') {
          return reply.code(result === 'invalid' ? 400 : 401).send({ error: result });
        }
        return reply.setCookie(name, result.token, {
          ...cookieOptions, secure: request.protocol === 'https', maxAge: sessionLifetime / 1000,
        }).send(present(result.session, request));
      });
    }
    api.post(prefix + 'logout', async (request, reply) => {
      auth.logout(request.cookies[name]);
      reply.clearCookie(name, { ...cookieOptions, secure: request.protocol === 'https' });
      return present(auth.status(undefined), request);
    });
  });
  return (request: FastifyRequest) => auth.current(request.cookies[name])?.id === request.ownerId;
}
