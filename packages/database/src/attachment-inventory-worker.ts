import { lstatSync, realpathSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { attachmentInventory, databaseIdentity } from './attachment-inventory.js';
import { databaseFile, inspectSchema, schemaVersion } from './schema.js';
import { Database } from './sqlite.js';
import { snapshot } from './transaction.js';

function scan() {
  const { directory, library, file, identity } = workerData as {
    directory: string; library: string; file: string; identity: string;
  };
  const path = databaseFile(directory);
  function verifyPath() {
    if (!lstatSync(directory).isDirectory() || realpathSync(path) !== realpathSync(file)
        || databaseIdentity(path) !== identity) throw new Error('Wrong database.');
  }
  verifyPath();
  const db = new Database(path, { readOnly: true });
  try {
    const result = snapshot(db)(() => {
      if (inspectSchema(db) !== schemaVersion || !db.prepare('SELECT 1 FROM libraries WHERE id=?').get(library)) {
        throw new Error('Unavailable library.');
      }
      return attachmentInventory(db, directory).summary(library);
    });
    verifyPath();
    return result;
  } finally {
    db.close();
  }
}

parentPort!.postMessage(scan());
