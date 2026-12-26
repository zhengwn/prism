import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serverStorage } from './storage.js';
import { buildApp } from './app.js';

const port = Number(process.env.PRISM_SERVER_PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PRISM_SERVER_PORT');

const webRoot = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const storage = serverStorage();
const app = buildApp({ storage, ...(existsSync(webRoot + 'index.html') ? { webRoot } : {}) });

try {
  const host = process.env.PRISM_SERVER_CONTAINER === '1' ? '0.0.0.0' : '127.0.0.1';
  const address = await app.listen({ host, port });
  console.log('Prism listening on', address);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => { void app.close(); });
  }
} catch (error) {
  await app.close();
  throw error;
}
