import { PageError, type Documents } from '@prism/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';

function owner(request: FastifyRequest) {
  if (!request.ownerId) throw new PageError('missing');
  return request.ownerId;
}

export function registerDocuments(app: FastifyInstance, documents: Documents) {
  app.register(async routes => {
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof PageError) {
        const status = error.reason === 'missing' ? 404 : error.reason === 'invalid' ? 400 : 409;
        return reply.code(status).send({ error: error.reason, latest: error.latest });
      }
      if (error instanceof Error && 'statusCode' in error && Number(error.statusCode) < 500) {
        return reply.code(400).send({ error: 'invalid' });
      }
      return reply.code(503).send({ error: 'unavailable' });
    });
    routes.get<{ Querystring: Record<string, unknown> }>('/', async request =>
      documents.list(owner(request), request.query));
    routes.get<{ Params: { id: string } }>('/:id', async request =>
      documents.read(owner(request), request.params.id));
    routes.post('/', async (request, reply) =>
      reply.code(201).send(documents.write(owner(request), null, request.body)));
    routes.patch<{ Params: { id: string } }>('/:id', async request =>
      documents.write(owner(request), request.params.id, request.body));
  }, { prefix: '/api/v1/documents' });
}
