import { PageError, type LibraryServices } from '@prism/core';
import type { FastifyInstance } from 'fastify';
import { owner } from './documents.js';

type Query = { Querystring: Record<string, unknown> };
type Item = Query & { Params: { id: string } };

function noQuery(query: Query['Querystring']) {
  if (Object.keys(query).length) throw new PageError('invalid');
}

function positive(query: Query['Querystring'], field: 'version' | 'release') {
  const value = query[field];
  if (Object.keys(query).length !== 1 || typeof value !== 'string' || !/^[1-9]\d*$/.test(value)
      || !Number.isSafeInteger(Number(value))) throw new PageError('invalid');
  return Number(value);
}

type SkillRoutes = Pick<LibraryServices['skills'], 'list' | 'detail' | 'connections' | 'write' | 'export'>;

export function registerSkills(app: FastifyInstance, skills: SkillRoutes) {
  const path = '/api/v1/skills';
  app.get<Query>(path, async request => skills.list(owner(request), request.query));
  app.get<Query>(path + '/agents', async request => {
    noQuery(request.query);
    return skills.connections(owner(request));
  });
  app.get<Item>(path + '/:id', async request => {
    const version = Object.keys(request.query).length ? positive(request.query, 'version') : undefined;
    return skills.detail(owner(request), request.params.id, version);
  });
  app.post<Query>(path, async (request, reply) => {
    noQuery(request.query);
    const entry = skills.write(owner(request), null, request.body);
    return reply.code(201).send(entry);
  });
  app.patch<Item>(path + '/:id', async request => {
    noQuery(request.query);
    return skills.write(owner(request), request.params.id, request.body);
  });
  app.get<Item>(path + '/:id/export', async (request, reply) => {
    const markdown = skills.export(owner(request), request.params.id, positive(request.query, 'release'));
    return reply.type('text/markdown; charset=utf-8')
      .header('Content-Disposition', 'attachment; filename="SKILL.md"')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cross-Origin-Resource-Policy', 'same-origin')
      .header('Cache-Control', 'no-store, no-transform')
      .send(markdown);
  });
}
