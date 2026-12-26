// Dedicated local fixture. This launcher is excluded from the deployment image.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../apps/server/dist/app.js';
import { hashPassword } from '../packages/core/dist/auth.js';
import { openMemoryStorage } from '../packages/database/dist/index.js';

if (process.env.NODE_ENV === 'production' || process.env.PRISM_SERVER_CONTAINER === '1') {
  throw new Error('The local test account is unavailable in production and containers.');
}
const port = Number(process.env.PRISM_DEV_PORT ?? 8788);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid PRISM_DEV_PORT');

// Never read the server data directory or modify a stored owner.
const storage = openMemoryStorage();
const webRoot = fileURLToPath(new URL('../apps/web/dist/', import.meta.url));
const app = buildApp({ storage, webRoot });
try {
  const credential = await hashPassword('admin');
  storage.auth.transaction(() => storage.auth.createOwner(randomUUID(), 'admin', credential));
  const address = await app.listen({ host: '127.0.0.1', port });
  console.log('Prism local test instance (in memory):', address);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { void app.close(); });
  }
} catch (error) {
  await app.close();
  throw error;
}
