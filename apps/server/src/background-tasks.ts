import type { Worker } from 'node:worker_threads';

type WorkerTask = {
  worker(): Worker | undefined;
  busy?(): boolean;
  check(): void;
  failed(): void;
  shutdown?(worker: Worker): void;
};

// A one-shot worker is busy until exit. Services keeping a worker between
// requests provide their own busy check and graceful shutdown message.
export function scheduleWorker(intervalMs: number, task: WorkerTask) {
  let stopping: Promise<void> | undefined;
  function tick() {
    if (stopping) return;
    try {
      if (task.busy ? task.busy() : task.worker()) return;
      task.check();
    } catch { task.failed(); }
  }

  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();

  return function stop() {
    clearInterval(timer);
    return stopping ??= new Promise<void>(resolve => {
      const worker = task.worker();
      if (!worker) return resolve();
      worker.once('exit', () => resolve());
      task.shutdown?.(worker);
    });
  };
}
