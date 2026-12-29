import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { s3FromEnv } from './s3.js';
import { startExports } from './export-service.js';
import { maintenanceConfig, maintenanceStatus } from './maintenance-config.js';
import { startMaintenance } from './maintenance-service.js';
import { dataDirectory, serverStorage } from './storage.js';
import { embeddingFromEnv } from './embedding.js';
import { buildApp, validateAccess } from './app.js';
import { containerWebPort, gatewayFromEnv, readingOrigin, serverPort } from './gateway.js';
import { oauthClientsFromEnv } from './oauth-clients.js';

const port = serverPort(process.env);
const webPort = containerWebPort(process.env);

const webRoot = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const container = process.env.PRISM_SERVER_CONTAINER === '1';
// Preserve the original hint for existing Compose files and their Web clients.
const ownerSetup = !container ? 'source' : process.env.PRISM_DOCKER_INSTALLER === '1' ? 'installer'
  : process.env.PRISM_UBUNTU_INSTALLER === '1' ? 'ubuntu' : 'compose';
const containerGateway = process.env.PRISM_CONTAINER_GATEWAY === '1';
const vite = process.argv[2] === '--vite' && !container;
const localMcp = process.env.PRISM_LOCAL_MCP === '1';
const gateway = gatewayFromEnv(process.env);
const gatewayMcp = process.env.PRISM_GATEWAY_MCP === '1';
const oauthClients = oauthClientsFromEnv(process.env);
const oauthRedirectUri = process.env.PRISM_OAUTH_REDIRECT_URI;
if (process.env.PRISM_CONTAINER_GATEWAY !== undefined && !['0', '1'].includes(process.env.PRISM_CONTAINER_GATEWAY)) {
  throw new Error('Invalid PRISM_CONTAINER_GATEWAY.');
}
if (containerGateway && (!container || !gateway)) {
  throw new Error('PRISM_CONTAINER_GATEWAY requires a container and complete HTTPS gateway configuration.');
}
if (containerGateway && process.env.PRISM_GATEWAY_MCP !== undefined && !['0', '1'].includes(process.env.PRISM_GATEWAY_MCP)) {
  throw new Error('Invalid PRISM_GATEWAY_MCP.');
}
if (container && (localMcp || (!containerGateway && (gateway || gatewayMcp)))) {
  throw new Error('MCP and HTTPS gateway mode require the loopback-only server.');
}
// Only the existing Web-only image may listen on all container interfaces.
// A gateway shares this loopback namespace or runs on the same Linux host.
const host = container && !containerGateway ? '0.0.0.0' : '127.0.0.1';
const access = {
  localMcp, gatewayMcp, ...(gateway && { gateway }), ...(oauthClients && { oauthClients }),
  ...(oauthRedirectUri !== undefined && { oauthRedirectUri }),
};
validateAccess(access);
const embedding = embeddingFromEnv(process.env);
const storage = serverStorage();
const maintenance = maintenanceConfig(process.env, dataDirectory(), webRoot);
const backend = storage.documents.delivery.target() ? s3FromEnv(process.env) : undefined;
let exportsJob: ReturnType<typeof startExports> | undefined;
let maintenanceJob: ReturnType<typeof startMaintenance> | undefined;
const app = buildApp({
  ownerSetup,
  maintenanceStatus: () => maintenanceJob?.status() ?? maintenanceStatus(maintenance),
  ...(process.env.PRISM_EXPORT_DIR !== undefined && { exportStatus: () => exportsJob!.status() }),
  backend, embedding, vite, containerWebPort: webPort,
  ...(process.env.PRISM_MAX_ATTACHMENT_BYTES !== undefined && { maxAttachmentBytes: Number(process.env.PRISM_MAX_ATTACHMENT_BYTES) }),
  storage, ...access, ...(existsSync(webRoot + 'index.html') ? { webRoot } : {}),
});

try {
  if (process.env.PRISM_EXPORT_DIR !== undefined) {
    exportsJob = startExports(dataDirectory(), webRoot, process.env.PRISM_EXPORT_DIR, storage.documents.delivery,
      () => Boolean(storage.auth.owner()), readingOrigin(webPort ?? port, gateway?.origin, vite));
    app.addHook('onClose', async () => exportsJob?.stop());
  }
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
