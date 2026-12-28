import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { s3FromEnv } from './s3.js';
import { startExports } from './export-service.js';
import { maintenanceConfig, maintenanceStatus } from './maintenance-config.js';
import { startMaintenance } from './maintenance-service.js';
import { dataDirectory, serverStorage } from './storage.js';
import { embeddingFromEnv } from './embedding.js';
import { buildApp } from './app.js';
import { gatewayFromEnv, readingOrigin } from './gateway.js';
import { oauthClientsFromEnv } from './oauth-clients.js';

const port = Number(process.env.PRISM_SERVER_PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PRISM_SERVER_PORT');

const webRoot = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const vite = process.argv[2] === '--vite' && process.env.PRISM_SERVER_CONTAINER !== '1';
const localMcp = process.env.PRISM_LOCAL_MCP === '1';
const gateway = gatewayFromEnv(process.env);
const gatewayMcp = process.env.PRISM_GATEWAY_MCP === '1';
const oauthClients = oauthClientsFromEnv(process.env);
const oauthRedirectUri = process.env.PRISM_OAUTH_REDIRECT_URI;
if ((localMcp || gateway || gatewayMcp) && process.env.PRISM_SERVER_CONTAINER === '1') {
  throw new Error('MCP and HTTPS gateway mode require the loopback-only server.');
}
const embedding = embeddingFromEnv(process.env);
const storage = serverStorage();
const maintenance = maintenanceConfig(process.env, dataDirectory(), webRoot);
const backend = storage.documents.delivery.target() ? s3FromEnv(process.env) : undefined;
let exportsJob: ReturnType<typeof startExports> | undefined;
let maintenanceJob: ReturnType<typeof startMaintenance> | undefined;
const app = buildApp({
  maintenanceStatus: () => maintenanceJob?.status() ?? maintenanceStatus(maintenance),
  ...(process.env.PRISM_EXPORT_DIR !== undefined && { exportStatus: () => exportsJob!.status() }),
  backend, embedding, vite,
  ...(process.env.PRISM_MAX_ATTACHMENT_BYTES !== undefined && { maxAttachmentBytes: Number(process.env.PRISM_MAX_ATTACHMENT_BYTES) }),
  storage, localMcp, gatewayMcp, ...(gateway && { gateway }), ...(oauthClients && { oauthClients }),
  ...(oauthRedirectUri !== undefined && { oauthRedirectUri }), ...(existsSync(webRoot + 'index.html') ? { webRoot } : {}),
});

try {
  if (process.env.PRISM_EXPORT_DIR !== undefined) {
    exportsJob = startExports(dataDirectory(), webRoot, process.env.PRISM_EXPORT_DIR, storage.documents.delivery,
      () => Boolean(storage.auth.owner()), readingOrigin(port, gateway?.origin, vite));
    app.addHook('onClose', async () => exportsJob?.stop());
  }
  const host = process.env.PRISM_SERVER_CONTAINER === '1' ? '0.0.0.0' : '127.0.0.1';
  app.addHook('onClose', async () => maintenanceJob?.stop());
  const address = await app.listen({ host, port });
  maintenanceJob = startMaintenance(maintenance, () => Boolean(storage.auth.owner()));
  console.log('Prism listening on', address);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { void app.close(); });
  }
} catch (error) {
  await app.close();
  throw error;
}
