import { Readable } from 'node:stream';
import { sourceLimits } from '@prism/contracts';
import { PageError, type LibraryServices } from '@prism/core';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { owner } from './documents.js';

type Query = { Querystring: Record<string, unknown> };
type Item = Query & { Params: { id: string } };

function integer(value: unknown) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new PageError('invalid');
  }
  return Number(value);
}

function checkQuery(request: FastifyRequest<Query>, allowed: string[] = []) {
  if (Object.keys(request.query).some(key => !allowed.includes(key))) throw new PageError('invalid');
}

function disposition(name: string) {
  // Keep the ASCII fallback fixed. Only the UTF-8 parameter carries the user-supplied name.
  const safe = name.replace(/[\\/\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="attachment"; filename*=UTF-8''${encoded}`;
}

type SourceRoutes = {
  sources: Pick<LibraryServices['sources'], 'list' | 'read' | 'write' | 'grant' | 'permissions' | 'linked' | 'associate'>;
  attachments: Pick<LibraryServices['attachments'], 'maxBytes' | 'receive' | 'open' | 'inventory' | 'uses'>;
};

export function registerSources(app: FastifyInstance, { sources, attachments }: SourceRoutes,
    current: (request: FastifyRequest) => boolean) {
  const { chunkBytes } = sourceLimits;

  app.get<Query>('/api/v1/sources', async request => sources.list(owner(request), request.query));
  app.get<Item>('/api/v1/sources/:id', async request => {
    checkQuery(request, ['version']);
    const version = request.query.version;
    return sources.read(owner(request), request.params.id, version === undefined ? undefined : integer(version));
  });
  app.post<Query>('/api/v1/sources', async (request, reply) => {
    checkQuery(request);
    const result = sources.write(owner(request), null, request.body);
    return reply.code(result.duplicate ? 200 : 201).send(result);
  });
  app.post<Item>('/api/v1/sources/:id/snapshots', async (request, reply) => {
    checkQuery(request);
    const result = sources.write(owner(request), request.params.id, request.body);
    return reply.code(result.duplicate ? 200 : 201).send(result);
  });
  app.get<Item>('/api/v1/sources/:id/permissions', async request => {
    checkQuery(request);
    return sources.permissions(owner(request), request.params.id);
  });
  app.post<Item>('/api/v1/sources/:id/permissions', { bodyLimit: 4096 }, async request => {
    checkQuery(request);
    return sources.grant(owner(request), request.params.id, request.body);
  });
  app.get<Item>('/api/v1/documents/:id/sources', async request => {
    checkQuery(request);
    return sources.linked(owner(request), request.params.id);
  });
  app.post<Item>('/api/v1/documents/:id/sources', { bodyLimit: 4096 }, async request => {
    checkQuery(request);
    return sources.associate(owner(request), request.params.id, request.body);
  });

  app.get<Query>('/api/v1/attachment-storage', async (request, reply) => {
    checkQuery(request);
    const result = await attachments.inventory(owner(request));
    if (!current(request)) return reply.code(401).send({ error: 'unauthorized' });
    return result;
  });
  app.get<Item>('/api/v1/attachments/:id/uses', async request =>
    attachments.uses(owner(request), request.params.id, request.query));

  app.get<Query>('/api/v1/uploads', async request => {
    checkQuery(request);
    return { maxBytes: attachments.maxBytes, chunkBytes };
  });
  app.register(async uploads => {
    uploads.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, bytes, done) => done(null, bytes));
    uploads.post<Item>('/api/v1/uploads/:id', { bodyLimit: chunkBytes }, async request => {
      checkQuery(request, ['name', 'size', 'offset']);
      const { name, size, offset } = request.query;
      if (!Buffer.isBuffer(request.body) || typeof name !== 'string') throw new PageError('invalid');
      return attachments.receive(owner(request), {
        id: request.params.id, name, size: integer(size), offset: integer(offset),
      }, request.body, () => current(request));
    });
  });

  app.get<Item>('/api/v1/attachments/:id', async (request, reply) => {
    checkQuery(request);
    const actor = owner(request);
    const { id } = request.params;
    // Authenticate and verify the entire physical object before sending download headers.
    const read = await attachments.open(actor, id);
    if (!current(request)) return reply.code(401).send({ error: 'unauthorized' });
    const first = read(0, chunkBytes);
    reply.type('application/octet-stream')
      .header('Content-Length', first.file.size)
      .header('Content-Disposition', disposition(first.file.name))
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Cross-Origin-Resource-Policy', 'same-origin')
      .header('Cache-Control', 'no-store, no-transform');
    if (request.method === 'HEAD') return reply.send();
    function* chunks() {
      let part = first;
      while (true) {
        yield part.bytes;
        if (part.next === null) break;
        if (!current(request)) throw new PageError('missing');
        part = read(part.next, chunkBytes);
      }
    }
    return reply.send(Readable.from(chunks(), { objectMode: false }));
  });
}
