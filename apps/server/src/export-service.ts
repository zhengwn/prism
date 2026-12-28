import { Worker } from 'node:worker_threads';
import type { ExportStatus } from '@prism/contracts';
import type { DeliveryStore } from '@prism/core';
import { scheduleWorker } from './background-tasks.js';
import { exportCompletion, exportDirectory, exportKey } from './export-files.js';

export function startExports(data: string, webRoot: string, directory: string, delivery: DeliveryStore, ready: () => boolean,
    origin: string) {
  const destination = exportKey(directory);
  let worker: Worker | undefined;
  let state: ExportStatus['state'] = 'pending';
  let completed = exportCompletion(delivery, destination);
  let lastAudit: number | undefined;
  let stopped = false;

  function status(): ExportStatus {
    const generation = delivery.generation();
    // A concurrent rebuild may replace the manifest without changing any source revision.
    const stale = state === 'current' && (generation !== completed?.generation || delivery.manifest(destination) !== completed.manifest);
    return { state: stale ? 'pending' : state,
      generation, completedGeneration: completed?.generation ?? null, completedAt: completed?.completedAt ?? null,
      files: completed?.files ?? 0 };
  }

  function check() {
    if (!ready()) return;
    // Neither regular writes nor a backwards clock adjustment should postpone the sweep.
    const now = Date.now();
    const audit = lastAudit === undefined || now < lastAudit || now - lastAudit >= 300_000;
    if (!audit && status().state === 'current') return;
    const root = exportDirectory(directory, [data, webRoot]);
    if (!worker) {
      worker = new Worker(new URL('./export-worker.js', import.meta.url), { workerData: { data, root, origin }, env: {} });
      worker.on('error', () => { /* Handle the ensuing exit without exposing internal paths. */ });
      worker.once('exit', code => {
        worker = undefined;
        lastAudit = undefined;
        if (code !== 0 || !stopped || state === 'running') state = 'failed';
      });
    }
    state = 'running';
    worker.ref();
    worker.once('message', (result: NonNullable<typeof completed> | 'conflict' | 'pending') => {
      if (result === 'conflict' || result === 'pending') state = result;
      else {
        completed = result;
        state = 'current';
        if (audit) lastAudit = Date.now();
      }
      if (!stopped) worker?.unref();
    });
    worker.postMessage(audit ? 'audit' : 'incremental');
  }

  const stop = scheduleWorker(5000, {
    worker: () => worker,
    busy: () => state === 'running',
    check,
    failed: () => { state = 'failed'; },
    shutdown(active) {
      stopped = true;
      // Worker messages are FIFO. Finish any active publication before closing SQLite.
      active.ref();
      active.postMessage('stop');
    },
  });
  return { status, stop };
}
