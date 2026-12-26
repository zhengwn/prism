import { resolve } from 'node:path';
import { backupStorage, restoreStorage, upgradeStorage } from '@prism/database';
import { dataDirectory } from './storage.js';

const [action, ...args] = process.argv.slice(2);
if (action === 'backup' && args.length <= 1) {
  console.log(backupStorage(dataDirectory(), args[0] ? resolve(args[0]) : undefined));
} else if (action === 'restore' && args.length === 2 && args[0] && args[1]) {
  restoreStorage(resolve(args[0]), resolve(args[1]));
  console.log('Verified and restored to a new directory. Previous sessions and codes revoked.');
} else if (action === 'upgrade' && !args.length) {
  console.log(upgradeStorage(dataDirectory()) ?? 'Schema is current.');
} else {
  throw new Error('Use backup [root], restore <backup> <new-directory>, or upgrade.');
}
