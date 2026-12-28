import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { scheduleWorker } from '../../apps/server/src/background-tasks.js';
import { startExports } from '../../apps/server/dist/export-service.js';
import { openStorage } from '../../packages/database/src/index.js';

afterEach(() => vi.useRealTimers());

function waitingWorker() {
  const script = `import { parentPort } from 'node:worker_threads';
    parentPort.once('message', () => parentPort.close());`;
  const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(script)), { env: {}, execArgv: [] });
  onTestFinished(async () => { await worker.terminate(); });
  return worker;
}

test('a synchronous startup failure is reported once and retried only on the next scheduled check', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const failed = vi.fn();
  const check = vi.fn().mockImplementationOnce(() => { throw new Error('private diagnostic'); });
  const stop = scheduleWorker(5000, { check, worker: () => undefined, failed });
  expect(check).toHaveBeenCalledOnce();
  expect(failed.mock.calls).toEqual([[]]);
  vi.advanceTimersByTime(4999);
  expect(check).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(1);
  expect(check).toHaveBeenCalledTimes(2);
  await stop();
  vi.advanceTimersByTime(5000);
  expect(check).toHaveBeenCalledTimes(2);
});

test('a one-shot task skips overlapping intervals and shutdown waits for its worker to finish', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  let active: Worker | undefined;
  const check = vi.fn(() => { active = waitingWorker(); });
  const stop = scheduleWorker(60_000, { worker: () => active, check, failed: vi.fn() });
  vi.advanceTimersByTime(180_000);
  expect(check).toHaveBeenCalledOnce();
  expect(active).toBeDefined();
  const finished = vi.fn();
  const stopped = stop().then(finished);
  await Promise.resolve();
  expect(finished).not.toHaveBeenCalled();
  active!.postMessage('finish');
  await stopped;
  expect(finished).toHaveBeenCalledOnce();
});

test('an idle reusable worker accepts another check and receives only one shutdown message', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const worker = waitingWorker();
  const check = vi.fn();
  const shutdown = vi.fn((active: Worker) => active.postMessage('stop'));
  let busy = false;
  const stop = scheduleWorker(5000, { worker: () => worker, busy: () => busy, check, failed: vi.fn(), shutdown });
  expect(check).toHaveBeenCalledOnce();
  busy = true;
  vi.advanceTimersByTime(10_000);
  expect(check).toHaveBeenCalledOnce();
  busy = false;
  vi.advanceTimersByTime(5000);
  expect(check).toHaveBeenCalledTimes(2);
  const first = stop();
  expect(stop()).toBe(first);
  expect(shutdown.mock.calls).toEqual([[worker]]);
  await first;
  vi.advanceTimersByTime(5000);
  expect(check).toHaveBeenCalledTimes(2);
});

test('a failed busy check is contained and the next interval can still start work', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const busy = vi.fn(() => false).mockImplementationOnce(() => { throw new Error('transient'); });
  const failed = vi.fn();
  const check = vi.fn();
  const stop = scheduleWorker(5000, { worker: () => undefined, busy, check, failed });
  expect(failed).toHaveBeenCalledOnce();
  expect(check).not.toHaveBeenCalled();
  vi.advanceTimersByTime(5000);
  expect(check).toHaveBeenCalledOnce();
  await stop();
});

test('a backwards clock adjustment cannot postpone detection of an external export change', async () => {
  using tmp = fs.mkdtempDisposableSync(join(fs.realpathSync(tmpdir()), 'prism-audit-clock-'));
  const data = join(tmp.path, 'data');
  const root = join(tmp.path, 'export');
  const storage = openStorage(data);
  storage.auth.createOwner('owner', 'Tester', 'disabled');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const service = startExports(data, join(tmp.path, 'web'), root, storage.documents.delivery, () => true, 'http://127.0.0.1:8787');
  try {
    await vi.waitFor(() => expect(service.status().state).toBe('current'), { timeout: 3000 });
    const index = join(root, 'index.md');
    fs.writeFileSync(index, 'external change');
    vi.setSystemTime(Date.now() - 3600_000);
    vi.advanceTimersByTime(5000);
    expect(service.status().state).toBe('running');
    await vi.waitFor(() => expect(service.status().state).toBe('conflict'), { timeout: 3000 });
    expect(fs.readFileSync(index, 'utf8')).toBe('external change');
  } finally {
    await service.stop();
    storage.close();
  }
});
