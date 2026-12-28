// Dedicated local fixture. This launcher is excluded from the deployment image.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { embeddingFromEnv } from '../apps/server/dist/embedding.js';
import { buildApp } from '../apps/server/dist/app.js';
import { oauthClientsFromEnv } from '../apps/server/dist/oauth-clients.js';
import { hashPassword } from '../packages/core/dist/auth.js';
import { openMemoryStorage } from '../packages/database/dist/index.js';

if (process.env.NODE_ENV === 'production' || process.env.PRISM_SERVER_CONTAINER === '1') {
  throw new Error('The local test account is unavailable in production and containers.');
}
if (process.env.PRISM_HTTPS_ORIGIN !== undefined || process.env.PRISM_PROXY_SECRET_FILE !== undefined
    || process.env.PRISM_GATEWAY_MCP === '1') throw new Error('The test account cannot use a gateway.');
const port = Number(process.env.PRISM_DEV_PORT ?? 8788);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PRISM_DEV_PORT');

// Never read the server data directory or modify a stored owner.
const embedding = embeddingFromEnv(process.env);
const storage = openMemoryStorage();
const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));
const app = buildApp({
  embedding,
  ...(process.env.PRISM_MAX_ATTACHMENT_BYTES !== undefined && { maxAttachmentBytes: Number(process.env.PRISM_MAX_ATTACHMENT_BYTES) }),
  storage, webRoot, localMcp: process.env.PRISM_LOCAL_MCP === '1',
  oauthRedirectUri: process.env.PRISM_OAUTH_REDIRECT_URI, oauthClients: oauthClientsFromEnv(process.env),
});
try {
  const credential = await hashPassword('admin');
  storage.auth.transaction(() => storage.auth.createOwner(randomUUID(), 'admin', credential));
  const address = await app.listen({ host: '127.0.0.1', port });
  console.log('Prism local test instance (in memory):', address);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      // A browser can leave a speculative socket open after closing its
      // tab. This disposable in-memory server has no writes to drain.
      void app.close();
      app.server.closeAllConnections();
    });
  }
} catch (error) {
  await app.close();
  throw error;
}
