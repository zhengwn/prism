import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStorage } from '@prism/database';

export function dataDirectory() {
  const dir = process.env.PRISM_SERVER_DATA_DIR?.trim();
  return dir ? resolve(dir) : fileURLToPath(new URL('../../../data/server', import.meta.url));
}

export function serverStorage({ create = true } = {}) {
  return openStorage(dataDirectory(), { create });
}
