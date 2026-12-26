import fastifyStatic from '@fastify/static';
import { Documents, OwnerAuth, PrismService, type DocumentStore, type AuthStore, type Storage } from '@prism/core';
import { createProbe } from '@prism/mcp';
import Fastify from 'fastify';
import { createRequire } from 'node:module';
import { registerDocuments } from './documents.js';
import { registerAuth } from './auth.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

declare module 'fastify' {
  interface FastifyRequest {
    ownerId: string | null;
  }
}

interface AppOptions {
  storage: Storage & { auth: AuthStore; documents: DocumentStore };
  webRoot?: string;
  protocolProbe?: boolean;
}

export function buildApp({ storage, webRoot, protocolProbe }: AppOptions) {
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
  const service = new PrismService(version, storage);
  registerAuth(app, new OwnerAuth(storage.auth), storage.temporary);
  registerDocuments(app, new Documents(storage.documents));
  app.addHook('onClose', async () => service.close());
  app.get('/health', async (_request, reply) => {
    const result = service.health();
    return reply.header('Cache-Control', 'no-store')
      .code(result.status === 'ok' ? 200 : 503).send(result);
  });

  // Only enabled by the isolated protocol test. No deployment setting can turn this on.
  if (protocolProbe) {
    const handle = createProbe(service);
    app.post('/mcp', async (request, reply) => {
      reply.hijack();
      await handle({
        method: request.method,
        url: request.url,
        headers: request.headers,
        [Symbol.asyncIterator]: () => request.raw[Symbol.asyncIterator](),
      }, reply.raw, request.body);
    });
  }

  if (webRoot) app.register(fastifyStatic, {
    root: webRoot,
    dotfiles: 'deny',
    allowedPath: path => ['/', '/index.html', '/favicon.svg'].includes(path)
      || /^\/assets\/[\w.-]+\.(js|css)$/.test(path),
  });
  return app;
}
