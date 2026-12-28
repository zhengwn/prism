import rateLimit from '@fastify/rate-limit';
import { referencePath, snapshotPath } from '@prism/contracts';
import { AgentError, type Agents, type LibraryServices } from '@prism/core';
import { documentHandler } from '@prism/mcp';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { trustedOrigin } from './auth.js';
import type { registerOAuth } from './oauth.js';

function owner(request: FastifyRequest) {
  if (!request.ownerId) throw new AgentError('unauthorized');
  return request.ownerId;
}

type AgentServices = Parameters<typeof documentHandler>[1] & {
  tree: Pick<LibraryServices['tree'], 'agentScope'>;
};

export function registerAgents(app: FastifyInstance, agents: Agents, library: AgentServices, version: string,
    origins: { api(): string; web(): string }, oauth?: ReturnType<typeof registerOAuth>, httpsOrigin?: string) {
  function trusted(request: FastifyRequest) {
    return (httpsOrigin || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(request.ip))
      && trustedOrigin(request, httpsOrigin);
  }
  app.register(async api => {
    api.addHook('onRequest', async (request, reply) => {
      if (!trusted(request)) return reply.code(403).send({ error: 'forbidden' });
    });
    api.setErrorHandler((error, _request, reply) => {
      if (error instanceof AgentError) {
        const codes = { invalid: 400, missing: 404, unauthorized: 401, forbidden: 403 };
        return reply.code(codes[error.reason]).send({ error: error.reason });
      }
      if (error instanceof Error && 'statusCode' in error && Number(error.statusCode) < 500) {
        return reply.code(400).send({ error: 'invalid' });
      }
      return reply.code(503).send({ error: 'unavailable' });
    });
    api.get('/', async request => ({ endpoint: origins.api() + '/mcp', items: agents.list(owner(request)) }));
    api.get<{ Params: { id: string } }>('/:id/scope', async request =>
      library.tree.agentScope(owner(request), request.params.id));
    api.post('/', { bodyLimit: 4096 }, async (request, reply) =>
      reply.code(201).send(agents.create(owner(request), request.body)));
    api.post<{ Params: { id: string } }>('/:id/rotate', async request =>
      agents.rotate(owner(request), request.params.id));
    api.post<{ Params: { id: string } }>('/:id/revoke', async request =>
      agents.revoke(owner(request), request.params.id));
  }, { prefix: '/api/v1/agents' });

  app.register(async protocol => {
    await protocol.register(rateLimit, { max: 120, timeWindow: 60_000 });
    protocol.setErrorHandler((error, _request, reply) => {
      const code = error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
      reply.header('Cache-Control', 'no-store');
      if (code === 429) return reply.code(429).send({ error: 'limited' });
      if (code === 413) return reply.code(413).send({ error: 'too_large' });
      if (code >= 400 && code < 500) return reply.code(400).send({ error: 'invalid' });
      return reply.code(503).send({ error: 'unavailable' });
    });
    protocol.route({
      method: ['GET', 'POST', 'DELETE'], url: '/mcp',
      async handler(request, reply) {
        reply.header('Cache-Control', 'no-store');
        if (!trusted(request)) return reply.code(403).send({ error: 'forbidden' });
        if (request.url !== '/mcp') return reply.code(400).send({ error: 'invalid' });
        const bearer = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '');
        let session;
        try {
          if (oauth && !bearer?.[1]?.startsWith('prism_')) {
            const verified = await oauth.authenticate(request);
            if (verified instanceof Response) {
              const challenge = verified.headers.get('www-authenticate');
              if (challenge) reply.header('WWW-Authenticate', challenge);
              return reply.code(verified.status).send(await verified.json());
            }
            session = verified;
          } else {
            session = agents.authenticate(bearer?.[1] ?? '');
          }
        } catch (error) {
          if (error instanceof AgentError) {
            return reply.header('WWW-Authenticate', 'Bearer realm="Prism"').code(401).send({ error: 'unauthorized' });
          }
          return reply.code(503).send({ error: 'unavailable' });
        }
        if (request.method !== 'POST') return reply.header('Allow', 'POST').code(405).send();
        const base = origins.web() + '/';
        const handle = documentHandler(version, library, session, {
          document: (id, revision, anchor) => {
            const path = referencePath(id, revision, anchor);
            return { url: base + path, referencePath: path };
          },
          snapshot: (id, version) => {
            const path = snapshotPath(id, version);
            return { snapshotUrl: base + path, snapshotPath: path };
          },
        });
        // Only the pre-authorized, revocable session is supplied to the tools.
        const headers = { ...request.headers };
        delete headers.authorization;
        delete headers.cookie;
        delete headers['x-forwarded-for'];
        delete headers['x-forwarded-proto'];
        delete headers['x-prism-proxy-token'];
        reply.raw.setHeader('Cache-Control', 'no-store');
        reply.hijack();
        await handle({
          method: request.method, url: '/mcp', headers,
          [Symbol.asyncIterator]: () => request.raw[Symbol.asyncIterator](),
        }, reply.raw, request.body);
      },
    });
  });
}
