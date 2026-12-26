import { PageError, TemplateConflict, type Templates } from '@prism/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';

function owner(request: FastifyRequest) {
  if (!request.ownerId) throw new PageError('missing');
  return request.ownerId;
}

export function registerTemplates(app: FastifyInstance, templates: Templates) {
  app.register(async routes => {
    routes.setErrorHandler((error, _request, reply) => {
      if (error instanceof TemplateConflict) return reply.code(409).send({ error: 'conflict', latest: error.latest });
      if (error instanceof PageError) {
        return reply.code(error.reason === 'missing' ? 404 : error.reason === 'invalid' ? 400 : 409)
          .send({ error: error.reason });
      }
      if (error instanceof Error && 'statusCode' in error && Number(error.statusCode) < 500) {
        return reply.code(400).send({ error: 'invalid' });
      }
      return reply.code(503).send({ error: 'unavailable' });
    });
    routes.get<{ Querystring: Record<string, unknown> }>('/', async request => templates.list(owner(request), request.query));
    routes.get('/agents', async request => templates.connections(owner(request)));
    routes.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/:id', async request => {
      const { version } = request.query;
      if (Object.keys(request.query).some(key => key !== 'version')
          || (version !== undefined && (typeof version !== 'string' || !/^[1-9]\d*$/.test(version)))) {
        throw new PageError('invalid');
      }
      return templates.get(owner(request), request.params.id, version === undefined ? undefined : Number(version));
    });
    routes.post('/', async (request, reply) => reply.code(201).send(templates.write(owner(request), null, request.body)));
    routes.patch<{ Params: { id: string } }>('/:id', async request =>
      templates.write(owner(request), request.params.id, request.body));
  }, { prefix: '/api/v1/templates' });
}
