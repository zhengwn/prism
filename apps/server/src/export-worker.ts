import { parentPort, workerData } from 'node:worker_threads';
import { openStorage } from '@prism/database';
import { ExportConflict, publishMarkdown } from './export-files.js';

// A separate connection lets document requests proceed during rendering and file verification.
const paths = workerData as { data: string; root: string; origin: string };
try {
  const storage = openStorage(paths.data, { create: false });
  try {
    const owner = storage.auth.owner();
    if (!owner) throw new Error('Missing owner.');
    publishMarkdown(storage.documents, owner.id, paths.root, false, paths.origin);
    parentPort!.postMessage('current');
  } finally {
    storage.close();
  }
} catch (error) {
  parentPort!.postMessage(error instanceof ExportConflict ? 'conflict' : 'failed');
}
