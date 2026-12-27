import { Worker } from 'node:worker_threads';
import type { ExportStatus } from '@prism/contracts';
import type { DeliveryStore } from '@prism/core';
import { exportDirectory, exportKey } from './export-files.js';

export function startExports(data: string, webRoot: string, directory: string, delivery: DeliveryStore, ready: () => boolean,
    origin: string) {
  const destination = exportKey(directory);
  let active: Promise<void> | undefined;
  let state: ExportStatus['state'] = 'pending';
  let completed = delivery.ledger(destination);
  let stopped = false;

  function status(): ExportStatus {
    const generation = delivery.generation();
    return { state: state === 'current' && generation !== completed?.generation ? 'pending' : state,
      generation, completedGeneration: completed?.generation ?? null, completedAt: completed?.completedAt ?? null,
      files: completed?.files.length ?? 0 };
  }

  function check() {
    if (active || stopped) return;
    try {
      if (!ready()) return;
      if (status().state === 'current' && completed && Date.now() - completed.completedAt < 300_000) return;
      const root = exportDirectory(directory, [data, webRoot]);
      state = 'running';
      const worker = new Worker(new URL('./export-worker.js', import.meta.url), { workerData: { data, root, origin }, env: {} });
      active = new Promise<void>(resolve => {
        let result: ExportStatus['state'] = 'failed';
        worker.once('message', (message: 'current' | 'failed' | 'conflict') => { result = message; });
        worker.once('error', () => { result = 'failed'; });
        worker.once('exit', code => {
          try {
            state = code === 0 ? result : 'failed';
            if (state === 'current') completed = delivery.ledger(destination);
          } catch {
            state = 'failed';
          }
          active = undefined;
          resolve();
        });
      });
    } catch {
      state = 'failed';
    }
  }

  const timer = setInterval(check, 5000);
  timer.unref();
  check();
  return {
    status,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await active;
    },
  };
}
