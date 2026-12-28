import { fileURLToPath } from 'node:url';
import { exportDirectory, publishMarkdown, ExportConflict } from './export-files.js';
import { resolve } from 'node:path';
import { backupStorage, inspectStorage, rehearseBackup, rebuildSearchIndex, restoreStorage, upgradeStorage } from '@prism/database';
import { migrateAttachments } from '@prism/core';
import { dataDirectory, serverStorage } from './storage.js';
import { s3FromEnv } from './s3.js';
import { containerWebPort, readingOrigin, serverPort } from './gateway.js';

const [action, ...args] = process.argv.slice(2);
if (action === 'check' && !args.length) {
  console.log(JSON.stringify(inspectStorage(dataDirectory())));
} else if (action === 'rehearse' && args.length === 1 && args[0]) {
  console.log(JSON.stringify(rehearseBackup(resolve(args[0]))));
} else if (action === 'backup' && args.length <= 1) {
  console.log(backupStorage(dataDirectory(), args[0] ? resolve(args[0]) : undefined));
} else if (action === 'restore' && args.length === 2 && args[0] && args[1]) {
  restoreStorage(resolve(args[0]), resolve(args[1]));
  console.log('Verified and restored to a new directory. Previous sessions and codes revoked.');
} else if (action === 'export' && (!args.length || (args.length === 1 && args[0] === '--vite'))) {
  const port = containerWebPort(process.env) ?? serverPort(process.env);
  const origin = readingOrigin(port, process.env.PRISM_HTTPS_ORIGIN, args[0] === '--vite');
  const root = exportDirectory(process.env.PRISM_EXPORT_DIR ?? '', [
    dataDirectory(), fileURLToPath(new URL('../../web/dist/', import.meta.url)),
  ]);
  const storage = serverStorage({ create: false });
  try {
    const owner = storage.auth.owner();
    if (!owner) throw new Error('Missing owner.');
    console.log(publishMarkdown(storage.documents, owner.id, root, true, origin));
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- Never print underlying filesystem paths from the maintenance command.
    throw new Error(error instanceof ExportConflict ? 'Export conflict. Preserve external changes before retrying.' : 'Export failed.');
  } finally {
    storage.close();
  }
} else if (action === 'attachments' && args.length === 1
    && (args[0] === 's3' || args[0] === 'local' || args[0] === 'verify')) {
  const storage = serverStorage({ create: false });
  try {
    const target = storage.documents.delivery;
    const backend = args[0] === 's3' || (args[0] === 'verify' && target.target()) ? s3FromEnv(process.env) : undefined;
    try {
      const result = await migrateAttachments(target, backend, args[0]);
      console.log('Attachment backend', result.backend, 'verified files', result.verified);
    } finally {
      backend?.close();
    }
  } finally {
    storage.close();
  }
} else if (action === 'reindex' && !args.length) {
  rebuildSearchIndex(dataDirectory());
  console.log('Full-text index rebuilt. Derived local vectors cleared.');
} else if (action === 'upgrade' && !args.length) {
  console.log(upgradeStorage(dataDirectory()) ?? 'Schema is current.');
} else {
  throw new Error('Use check, rehearse <backup>, backup [root], restore <backup> <new-directory>, upgrade, reindex, export [--vite], or attachments <s3|local|verify>.');
}
