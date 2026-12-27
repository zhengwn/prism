import { AgentError, SkillChanged, PageError, type Documents } from '@prism/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export function owner(request: FastifyRequest) {
  if (!request.ownerId) throw new PageError('missing');
  return request.ownerId;
}

export function documentErrors(routes: FastifyInstance) {
  routes.setErrorHandler((error, _request, reply) => {
    if (error instanceof AgentError && error.reason === 'unauthorized') return reply.code(401).send({ error: error.reason });
    if (error instanceof SkillChanged) return reply.code(409).send({ error: 'skill_changed', currentVersion: error.currentVersion });
    if (error instanceof PageError) {
      const status = error.reason === 'missing' ? 404 : error.reason === 'invalid' ? 400
        : error.reason === 'too_large' ? 413 : error.reason === 'limited' ? 429
        : error.reason === 'attachment_unavailable' ? 503 : 409;
      return reply.code(status).send({ error: error.reason, latest: error.latest });
    }
    if (error instanceof Error && 'statusCode' in error && Number(error.statusCode) < 500) {
      return reply.code(error.statusCode === 413 ? 413 : 400).send({ error: 'invalid' });
    }
    return reply.code(503).send({ error: 'unavailable' });
  });
}

export function registerDocuments(app: FastifyInstance, documents: Documents) {
  app.register(async routes => {
    documentErrors(routes);
    routes.get<{ Querystring: Record<string, unknown> }>('/api/v1/changes', async request =>
      documents.reviews.changes(owner(request), request.query));
    routes.get<{ Querystring: Record<string, unknown> }>('/api/v1/proposals', async request =>
      documents.reviews.list(owner(request), request.query));
    routes.post<{ Params: { id: string } }>('/api/v1/proposals/:id', { bodyLimit: 4096 }, async request =>
      documents.reviews.decide(owner(request), request.params.id, request.body));
    routes.post<{ Params: { id: string } }>('/api/v1/documents/:id/confirm', { bodyLimit: 4096 }, async request =>
      documents.reviews.confirm(owner(request), request.params.id, request.body));
    routes.get('/api/v1/trash', async request => documents.trash.list(owner(request)));
    routes.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
      '/api/v1/documents/:id/trash/preview', async request => {
        if (Object.keys(request.query).length !== 1) throw new PageError('invalid');
        return documents.trash.preview(owner(request), request.params.id, request.query.operation);
      });
    routes.post<{ Params: { id: string } }>('/api/v1/documents/:id/trash', { bodyLimit: 4096 }, async request =>
      documents.trash.apply(owner(request), request.params.id, request.body));
  });
  app.register(async routes => {
    documentErrors(routes);
    routes.get<{ Querystring: Record<string, unknown> }>('/', async request =>
      documents.list(owner(request), request.query));
    routes.get<{ Querystring: Record<string, unknown> }>('/lookup', async request =>
      documents.lookup(owner(request), request.query));
    routes.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/:id/references', async request =>
      documents.references(owner(request), request.params.id, request.query));
    routes.get<{ Params: { id: string } }>('/:id', async request =>
      documents.read(owner(request), request.params.id));
    routes.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/:id/revisions', async request =>
      documents.history(owner(request), request.params.id, request.query));
    routes.get<{ Params: { id: string; version: string } }>('/:id/revisions/:version', async request =>
      documents.revision(owner(request), request.params.id, request.params.version));
    routes.post<{ Params: { id: string } }>('/:id/restore', { bodyLimit: 4096 }, async request =>
      documents.restore(owner(request), request.params.id, request.body));
    routes.get<{ Params: { id: string } }>('/:id/permissions', async request =>
      documents.tree.permissions(owner(request), request.params.id));
    routes.post<{ Params: { id: string } }>('/:id/move/preview', { bodyLimit: 4096 }, async request =>
      documents.tree.preview(owner(request), request.params.id, request.body));
    for (const action of ['permissions', 'move'] as const) {
      routes.post<{ Params: { id: string } }>('/:id/' + action, { bodyLimit: action === 'move' ? 4096 : 128 * 1024 }, async request =>
        documents.tree.apply(owner(request), request.params.id, action, request.body));
    }
    routes.post('/', async (request, reply) =>
      reply.code(201).send(documents.write(owner(request), null, request.body)));
    routes.patch<{ Params: { id: string } }>('/:id', async request =>
      documents.write(owner(request), request.params.id, request.body));
  }, { prefix: '/api/v1/documents' });
}
