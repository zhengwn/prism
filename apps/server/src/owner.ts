import { OwnerAuth } from '@prism/core';
import { serverStorage } from './storage.js';

const purpose = process.argv[2];
if ((purpose !== 'setup' && purpose !== 'recover') || process.argv.length !== 3) {
  throw new Error('Usage: node apps/server/dist/owner.js setup|recover');
}

const storage = serverStorage({ create: purpose === 'setup' });
try {
  const code = new OwnerAuth(storage.auth).issueCode(purpose);
  if (code) {
    console.error('Use this private, single-use code in the Prism Web form within 10 minutes.');
    console.log(code);
  } else {
    console.error(purpose === 'setup' ? 'Owner already exists. Use recover.' : 'No owner exists. Use setup.');
    process.exitCode = 1;
  }
} finally {
  storage.close();
}
