import { parentPort, workerData } from 'node:worker_threads';
import { ExportGenerationChanged, openStorage } from '@prism/database';
import { ExportConflict, exportCompletion, exportKey, publishMarkdown } from './export-files.js';

// Keep the connection and its projection cache private to this service instance.
const paths = workerData as { data: string; root: string; origin: string };
const destination = exportKey(paths.root);
const port = parentPort!;
const storage = openStorage(paths.data, { create: false });
port.on('message', (task: 'audit' | 'incremental' | 'stop') => {
  if (task === 'stop') {
    storage.close();
    port.close();
    return;
  }
  try {
    const owner = storage.auth.owner();
    if (!owner) throw new Error('Missing owner.');
    const result = publishMarkdown(storage.documents, owner.id, paths.root, false, paths.origin, task);
    // Verify every persisted row here. Send only the completion summary to the HTTP thread.
    const completed = exportCompletion(storage.documents.delivery, destination);
    if (!completed || completed.generation !== result.generation || completed.manifest !== result.manifest) {
      throw new Error('Export manifest changed.');
    }
    port.postMessage(completed);
  } catch (error) {
    if (error instanceof ExportGenerationChanged) {
      // The version guard ran before publication. Leave the previous
      // completion intact and let the next scheduled tick try fresh data.
      port.postMessage('pending');
      return;
    }
    if (error instanceof ExportConflict) {
      port.postMessage('conflict');
      return;
    }
    // A failed SQLite rollback may still own the writer lock. Signal failure
    // only through exit, so a retry cannot be sent to a worker being closed.
    process.exitCode = 1;
    port.close();
    storage.close();
  }
});
