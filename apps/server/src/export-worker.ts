import { parentPort, workerData } from 'node:worker_threads';
import { openStorage } from '@prism/database';
import { ExportConflict, publishMarkdown } from './export-files.js';

// A separate connection lets document requests proceed during rendering and file verification.
const paths = workerData as { data: string; root: string };
try {
  const storage = openStorage(paths.data);
  try {
    const owner = storage.auth.owner();
    if (!owner) throw new Error('Missing owner.');
    publishMarkdown(storage.documents, owner.id, paths.root);
    parentPort!.postMessage('current');
  } finally {
    storage.close();
  }
} catch (error) {
  parentPort!.postMessage(error instanceof ExportConflict ? 'conflict' : 'failed');
}
