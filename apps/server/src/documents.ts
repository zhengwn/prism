import { AgentError, SkillChanged, PageError, type LibraryServices } from '@prism/core';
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

type DocumentRoutes = {
  queries: Pick<LibraryServices['queries'], 'list' | 'lookup' | 'read' | 'readPath' | 'references' | 'history' | 'revision'>;
  commands: LibraryServices['commands'];
  reviews: Pick<LibraryServices['reviews'], 'changes' | 'list' | 'decide' | 'confirm'>;
  tree: Pick<LibraryServices['tree'], 'permissions' | 'preview' | 'apply'>;
  trash: Pick<LibraryServices['trash'], 'list' | 'preview' | 'apply'>;
};

export function registerDocuments(app: FastifyInstance, { queries, commands, tree, reviews, trash }: DocumentRoutes) {
  app.register(async routes => {
    documentErrors(routes);
    routes.get<{ Querystring: Record<string, unknown> }>('/api/v1/changes', async request =>
      reviews.changes(owner(request), request.query));
    routes.get<{ Querystring: Record<string, unknown> }>('/api/v1/proposals', async request =>
      reviews.list(owner(request), request.query));
    routes.post<{ Params: { id: string } }>('/api/v1/proposals/:id', { bodyLimit: 4096 }, async request =>
      reviews.decide(owner(request), request.params.id, request.body));
    routes.post<{ Params: { id: string } }>('/api/v1/documents/:id/confirm', { bodyLimit: 4096 }, async request =>
      reviews.confirm(owner(request), request.params.id, request.body));
    routes.get('/api/v1/trash', async request => trash.list(owner(request)));
    routes.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
      '/api/v1/documents/:id/trash/preview', async request => {
        if (Object.keys(request.query).length !== 1) throw new PageError('invalid');
        return trash.preview(owner(request), request.params.id, request.query.operation);
      });
    routes.post<{ Params: { id: string } }>('/api/v1/documents/:id/trash', { bodyLimit: 4096 }, async request =>
      trash.apply(owner(request), request.params.id, request.body));
  });
  app.register(async routes => {
    documentErrors(routes);
    routes.get<{ Querystring: Record<string, unknown> }>('/', async request =>
      queries.list(owner(request), request.query));
    routes.get<{ Querystring: Record<string, unknown> }>('/lookup', async request =>
      queries.lookup(owner(request), request.query));
    routes.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/:id/references', async request =>
      queries.references(owner(request), request.params.id, request.query));
    routes.get<{ Params: { id: string }; Querystring: { ancestors?: string } }>('/:id', async request =>
      request.query.ancestors === '1' ? queries.readPath(owner(request), request.params.id)
        : queries.read(owner(request), request.params.id));
    routes.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>('/:id/revisions', async request =>
      queries.history(owner(request), request.params.id, request.query));
    routes.get<{ Params: { id: string; version: string } }>('/:id/revisions/:version', async request =>
      queries.revision(owner(request), request.params.id, request.params.version));
    routes.post<{ Params: { id: string } }>('/:id/restore', { bodyLimit: 4096 }, async request =>
      commands.restore(owner(request), request.params.id, request.body));
    routes.get<{ Params: { id: string } }>('/:id/permissions', async request =>
      tree.permissions(owner(request), request.params.id));
    routes.post<{ Params: { id: string } }>('/:id/move/preview', { bodyLimit: 4096 }, async request =>
      tree.preview(owner(request), request.params.id, request.body));
    for (const action of ['permissions', 'move'] as const) {
      routes.post<{ Params: { id: string } }>('/:id/' + action, { bodyLimit: action === 'move' ? 4096 : 128 * 1024 }, async request =>
        tree.apply(owner(request), request.params.id, action, request.body));
    }
    routes.post('/', async (request, reply) =>
      reply.code(201).send(commands.write(owner(request), null, request.body)));
    routes.patch<{ Params: { id: string } }>('/:id', async request =>
      commands.write(owner(request), request.params.id, request.body));
  }, { prefix: '/api/v1/documents' });
}
