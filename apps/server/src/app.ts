import type { ExportStatus, MaintenanceStatus, OwnerSetup } from '@prism/contracts';
import { maintenanceStatus as disabledMaintenance } from './maintenance-config.js';
import fastifyStatic from '@fastify/static';
import { type ObjectBackend, type EmbeddingProvider, AgentError, Agents, createLibrary, OwnerAuth, PrismService, type AgentStore, type DocumentStore, type AuthStore, type Storage } from '@prism/core';
import { createProbe } from '@prism/mcp';
import Fastify from 'fastify';
import { createRequire } from 'node:module';
import { registerTemplates } from './templates.js';
import { registerSkills } from './skills.js';
import { registerSources } from './sources.js';
import { documentErrors, registerDocuments } from './documents.js';
import { registerAuth } from './auth.js';
import { registerAgents } from './agents.js';
import type { OAuthStore } from '@prism/database';
import { registerOAuth } from './oauth.js';
import { registeredClients, type OAuthClient } from './oauth-clients.js';
import { readingOrigin, registerGateway, type Gateway } from './gateway.js';

const { version } = createRequire(import.meta.url)('../package.json') as { version: string };

declare module 'fastify' {
  interface FastifyRequest {
    ownerId: string | null;
  }
}

interface AppOptions {
  storage: Storage & { auth: AuthStore; documents: DocumentStore; agents: AgentStore; oauth: OAuthStore };
  exportStatus?: () => ExportStatus;
  maintenanceStatus?: () => MaintenanceStatus;
  backend?: ObjectBackend | undefined;
  embedding?: EmbeddingProvider | undefined;
  maxAttachmentBytes?: number;
  webRoot?: string;
  ownerSetup?: OwnerSetup;
  containerWebPort?: number | undefined;
  vite?: boolean;
  protocolProbe?: boolean;
  localMcp?: boolean;
  oauthRedirectUri?: string;
  oauthClients?: OAuthClient[];
  gateway?: Gateway;
  gatewayMcp?: boolean;
}

type AccessOptions = Pick<AppOptions, 'localMcp' | 'gatewayMcp' | 'gateway' | 'oauthRedirectUri' | 'oauthClients' | 'protocolProbe'>;

// Also run this preflight before opening a persistent data directory.
export function validateAccess({ protocolProbe, localMcp, gateway, gatewayMcp, oauthClients, oauthRedirectUri }: AccessOptions,
    temporary = false) {
  if ((protocolProbe && (localMcp || gateway)) || (gateway && (localMcp || temporary)) || (gatewayMcp && !gateway)) {
    throw new Error('Incompatible local, test or gateway configuration.');
  }
  const clients = registeredClients(oauthClients, oauthRedirectUri, gateway?.origin);
  if (clients && !(localMcp || gatewayMcp)) throw new Error('OAuth requires explicit MCP enablement.');
  return clients;
}

export function buildApp(options: AppOptions) {
  const { storage, exportStatus, maintenanceStatus, backend, embedding, maxAttachmentBytes, webRoot,
    protocolProbe, localMcp = false, gateway, gatewayMcp = false, vite = false } = options;
  const clients = validateAccess(options, storage.temporary);
  const app = Fastify({ logger: false, bodyLimit: 1024 * 1024, trustProxy: gateway ? '127.0.0.1' : false });
  if (gateway) registerGateway(app, gateway);
  const service = new PrismService(version, storage);
  const target = storage.documents.delivery.target();
  if (target && backend?.fingerprint !== target) throw new Error('Configure the current S3 target or switch back to local storage offline.');
  // The development browser uses Vite. MCP and OAuth still use the bound API port.
  function port() {
    const address = app.server.address();
    return address && typeof address !== 'string' ? address.port : 8787;
  }
  const origins = {
    api: () => readingOrigin(port(), gateway?.origin),
    web: () => readingOrigin(options.containerWebPort ?? port(), gateway?.origin, vite),
  };
  const library = createLibrary(storage.documents, {
    maxAttachmentBytes, embedding, backend, readingOrigin: origins.web,
  });
  const current = registerAuth(app, new OwnerAuth(storage.auth), {
    temporary: Boolean(storage.temporary), mcp: localMcp || gatewayMcp,
    httpsOrigin: gateway?.origin, ownerSetup: options.ownerSetup,
  });
  registerDocuments(app, library);
  app.register(async routes => {
    documentErrors(routes);
    registerSources(routes, library, current);
    registerSkills(routes, library.skills);
    routes.get<{ Querystring: Record<string, unknown> }>('/api/v1/maintenance', async (request, reply) => {
      if (Object.keys(request.query).length) return reply.code(400).send({ error: 'invalid' });
      return maintenanceStatus?.() ?? disabledMaintenance();
    });
    routes.get('/api/v1/exports', async (): Promise<ExportStatus> => exportStatus?.() ?? {
      state: 'disabled', generation: 0, completedGeneration: null, completedAt: null, files: 0,
    });
    routes.post('/api/v1/search', { bodyLimit: 16 * 1024 }, async (request, reply) => {
      const owner = request.ownerId;
      if (!owner) return reply.code(401).send({ error: 'unauthorized' });
      return library.discovery.run(owner, request.body, request.signal, () => {
        if (!current(request)) throw new AgentError('unauthorized');
      });
    });
  });
  registerTemplates(app, library.templates);
  if (localMcp || gatewayMcp) {
    const agents = new Agents(storage.agents);
    const oauth = (clients || gatewayMcp)
      ? registerOAuth(app, agents, storage.auth, storage.oauth, clients ?? new Map(), gateway?.origin)
      : undefined;
    registerAgents(app, agents, library, version, origins, oauth, gateway?.origin);
  }
  app.addHook('onClose', async () => {
    try { library.attachments.close(); } finally { service.close(); }
  });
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
