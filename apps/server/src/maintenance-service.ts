import { Worker } from 'node:worker_threads';
import type { MaintenanceIssue, MaintenanceStatus } from '@prism/contracts';
import { scheduleWorker } from './background-tasks.js';
import { maintenanceStatus, type MaintenanceConfig } from './maintenance-config.js';

type Message = { status?: MaintenanceStatus; finished?: boolean; error?: MaintenanceIssue };

export function startMaintenance(config: MaintenanceConfig, ready: () => boolean) {
  let status = maintenanceStatus(config);
  let active: Worker | undefined;
  function failed(error: MaintenanceIssue) {
    status = { ...maintenanceStatus(config), state: 'failed' };
    for (const job of [status.backup, status.check]) if (job.intervalHours) job.error = error;
  }

  function check() {
    if (status.state === 'disabled') {
      status = maintenanceStatus(config);
      return;
    }
    if (!ready()) return;
    const worker = new Worker(new URL('./maintenance-worker.js', import.meta.url), {
      workerData: config, env: {}, execArgv: [],
    });
    active = worker;
    let finished = false;
    worker.on('message', (message: Message) => {
      if (message.status) status = message.status;
      else if (message.finished && !message.error) {
        // A second service process owns the maintenance lock.
        status = { ...maintenanceStatus(config), state: 'running' };
      }
      if (message.error) failed(message.error);
      if (message.finished) finished = true;
    });
    worker.once('error', () => { /* Handle exit without publishing internal errors. */ });
    worker.once('exit', code => {
      if (!finished || code !== 0) failed('worker');
      active = undefined;
    });
  }

  const stop = scheduleWorker(60_000, {
    worker: () => active,
    check,
    failed: () => failed('worker'),
  });
  return { status: () => status, stop };
}
