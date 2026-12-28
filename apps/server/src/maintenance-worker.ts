import { parentPort, workerData } from 'node:worker_threads';
import type { MaintenanceConfig } from './maintenance-config.js';
import { failureReason, runMaintenance } from './maintenance-job.js';

const port = parentPort!;
try {
  const result = runMaintenance(workerData as MaintenanceConfig, status => port.postMessage({ status }));
  port.postMessage({ finished: true, status: result });
} catch (error) {
  port.postMessage({ finished: true, error: failureReason(error, 'worker') });
}
