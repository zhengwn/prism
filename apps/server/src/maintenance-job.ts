import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { AutomaticBackup, MaintenanceIssue, MaintenanceRun, MaintenanceStatus } from '@prism/contracts';
import { createCheckedBackup, inspectStorage, InspectionError, rehearseBackup, storageFootprint, withMaintenanceState } from '@prism/database';
import { backupCatalog, backupDirectory } from './backup-catalog.js';
import { diskSpace, instanceIdentity, maintenanceStatus, type MaintenanceConfig } from './maintenance-config.js';

type Task = NonNullable<MaintenanceStatus['task']>;
type Job = 'backup' | 'check';
type Catalog = ReturnType<typeof backupCatalog>;
const hour = 3600_000;
const issues: MaintenanceIssue[] = [
  'database', 'index', 'attachments', 'backup', 'space', 'rehearsal', 'catalog', 'retention', 'interrupted', 'worker',
];

export function failureReason(error: unknown, fallback: MaintenanceIssue): MaintenanceIssue {
  if (error instanceof InspectionError) return error.reason;
  if (error instanceof Error && (('code' in error && (error.code === 'ENOSPC' || error.code === 'EDQUOT'))
      || ('errcode' in error && error.errcode === 13))) return 'space';
  return fallback;
}

function valid(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

function timestamp(n: unknown): n is number {
  return valid(n) && Number.isFinite(new Date(n).getTime());
}

function schedule(run: MaintenanceRun, now: number) {
  if (!run.intervalHours) return;
  // An earlier wall clock cannot make the previous attempt due again.
  run.nextAt = run.lastAttempt === null ? now : run.lastAttempt + run.intervalHours * hour;
}

// Never spread stored JSON into the status response. Only accept the scalar
// fields we own, and always recompute deadlines from the current configuration.
function load(status: MaintenanceStatus, json: string | undefined, now: number) {
  const record = json === undefined ? undefined : JSON.parse(json) as
    Pick<MaintenanceStatus, Job | 'inspection'> & { audits: [string, number][]; destination?: string };
  if (json !== undefined && (!record || !Array.isArray(record.audits)
      || (record.destination !== undefined && (typeof record.destination !== 'string' || !/^\d+:\d+$/.test(record.destination))))) {
    throw new Error('Invalid maintenance history.');
  }
  for (const job of ['backup', 'check'] as const) {
    const run = status[job];
    if (record) {
      const { lastAttempt, lastSuccess, error } = record[job];
      if ((lastAttempt !== null && !timestamp(lastAttempt)) || (lastSuccess !== null && !timestamp(lastSuccess))
          || (error !== null && !issues.includes(error))) throw new Error('Invalid task history.');
      Object.assign(run, { lastAttempt, lastSuccess, error });
    }
    schedule(run, now);
  }
  if (record?.inspection) {
    const { schema, files, bytes } = record.inspection;
    if (!valid(schema) || !valid(files) || !valid(bytes)) throw new Error('Invalid inspection.');
    status.inspection = { schema, files, bytes };
  }
  const audits = new Map<string, number>();
  for (const pair of record?.audits ?? []) {
    const [name, time] = pair;
    if (!Array.isArray(pair) || pair.length !== 2 || typeof name !== 'string' || !/^prism-\d+-[a-zA-Z0-9]{6}$/.test(name)
        || typeof time !== 'number' || !timestamp(Math.abs(time)) || audits.has(name)) throw new Error('Invalid audit.');
    audits.set(name, time);
  }
  return { audits, destination: record?.destination };
}

function destinationId(root: string) {
  const folder = lstatSync(root, { bigint: true });
  if (!folder.isDirectory()) throw new Error('Invalid backup directory.');
  return folder.dev + ':' + folder.ino;
}

function reserve(path: string, minimum: number, required: number) {
  const space = diskSpace(path, minimum);
  if (!space || !valid(required) || space.available - minimum < required) throw new InspectionError('space');
}

// Synchronous work runs in a dedicated thread. The separate scheduling database
// holds the lease while the knowledge database remains available to writers.
export function runMaintenance(config: MaintenanceConfig, report: (status: MaintenanceStatus) => void, clock = Date.now) {
  const { data, backupDir, identity, minimum, keep, prune } = config;
  const status = maintenanceStatus(config);
  if (status.state === 'disabled') return status;
  function current() {
    if (instanceIdentity(data) !== identity) throw new InspectionError('database');
  }
  current();
  const scope = createHash('sha256').update(JSON.stringify([identity, backupDir])).digest('hex');
  return withMaintenanceState(data, scope, (previous, persist, assertCurrent) => {
    const now = clock();
    const history = load(status, previous, now);
    const { audits } = history;
    const { check, backup, retention, disk } = status;
    function save(pending?: Job) {
      // A checkpoint during pruning must still look interrupted if the worker
      // exits between removing two copies. Report success only at the end.
      const state = { check, backup, inspection: status.inspection, audits: [...audits], destination: history.destination };
      if (pending) state[pending] = { ...state[pending], error: 'interrupted' };
      persist(JSON.stringify(state));
    }
    function progress(task: Task) {
      status.task = task;
      status.state = 'running';
      report(status);
      current();
      assertCurrent();
    }
    let catalog: Catalog | undefined;
    let catalogError: MaintenanceIssue | undefined;
    let entries: AutomaticBackup[] = [];
    function inventory() {
      if (!catalog) return;
      const { items, invalid } = catalog.list(audits.keys());
      entries = items;
      // A missing registration is an anomaly. Only a completed managed prune
      // can retire an expected backup, including one that failed a rehearsal.
      for (const item of items) if (!audits.has(item.name)) audits.set(item.name, item.verifiedAt);
      const usable = items.filter(item => (audits.get(item.name) ?? item.verifiedAt) > 0);
      const newest = usable[0];
      status.latest = newest ? { ...newest, verifiedAt: audits.get(newest.name) ?? newest.verifiedAt } : null;
      retention.invalid = invalid + items.length - usable.length;
      retention.count = usable.length;
      retention.excess = Math.max(0, usable.length - keep);
    }
    if (backupDir) {
      try {
        // Do not recreate a mount point on the underlying volume when the
        // configured backup disk goes away between two worker invocations.
        if (history.destination || backup.lastSuccess !== null || audits.size) {
          const id = destinationId(backupDir);
          if (history.destination && history.destination !== id) throw new Error('Backup directory changed.');
        }
        const root = backupDirectory(backupDir, config.excluded);
        const id = destinationId(root);
        if (history.destination && history.destination !== id) throw new Error('Backup directory changed.');
        disk.backup = diskSpace(root, minimum);
        catalog = backupCatalog(data, root);
        inventory();
        if (!history.destination) {
          history.destination = id;
          save();
        }
      } catch (error) {
        catalog = undefined;
        catalogError = failureReason(error, 'catalog');
      }
    }
    function attempt(job: Job, work: () => void) {
      const run = status[job];
      if (run.nextAt === null || run.nextAt > now) return;
      current();
      run.lastAttempt = clock();
      save(job);
      run.error = null;
      progress(job);
      try {
        work();
        run.lastSuccess = clock();
      } catch (error) {
        const stage = status.task;
        const reason = failureReason(error, stage === 'check' ? 'database' : stage ?? 'worker');
        run.error = job === 'backup' && catalogError ? catalogError
          : stage === 'rehearsal' && reason !== 'space' ? 'rehearsal' : reason;
      }
      schedule(run, clock());
      save();
    }

    function rehearse(folder: string, item: AutomaticBackup) {
      const size = Number(lstatSync(join(folder, 'snapshot.sqlite')).size);
      reserve(backupDir!, minimum, size + item.bytes);
      try {
        const result = rehearseBackup(folder, backupDir!);
        if (result.schema !== item.schema || result.files !== item.files || result.bytes !== item.bytes) {
          throw new Error('Inconsistent backup.');
        }
        audits.set(item.name, clock());
      } catch (error) {
        if (failureReason(error, 'rehearsal') === 'space') throw error;
        // Preserve the last attempt time even on failure so one corrupt copy
        // never starves the rest of the rotation.
        audits.set(item.name, -clock());
        throw new Error('Rehearsal failed.', { cause: error });
      }
    }

    attempt('check', () => {
      const size = storageFootprint(data);
      reserve(data, minimum, size.databaseBytes);
      status.inspection = inspectStorage(data, data);
      // Rotate through existing copies. A new backup is always rehearsed separately.
      if (!backupDir || !catalog || !entries.length) return;
      const last = (item: AutomaticBackup) => Math.abs(audits.get(item.name) ?? item.verifiedAt);
      const oldest = entries.reduce((a, b) => last(a) < last(b) ? a : b);
      progress('rehearsal');
      catalog.assertCurrent();
      try {
        rehearse(join(backupDir, oldest.name), oldest);
      } finally {
        inventory();
      }
    });
    attempt('backup', () => {
      if (!backupDir || !catalog) throw new InspectionError('backup');
      const registry = catalog;
      registry.assertCurrent();
      reserve(data, minimum, 0);
      const size = storageFootprint(data);
      // Leave room for both the copy and an independently restored database and files.
      reserve(backupDir, minimum, 2 * (size.databaseBytes + size.bytes));
      const createdAt = clock();
      // Capture the validated input while it is still private. Recheck it
      // after publication and again when registering the tested recovery point.
      let captured = '';
      let payload = 0;
      const folder = createCheckedBackup(data, backupDir, (staged, info) => {
        current();
        assertCurrent();
        captured = registry.capture(staged);
        payload = info.bytes + lstatSync(join(staged, 'snapshot.sqlite')).size;
      });
      progress('rehearsal');
      if (registry.capture(folder) !== captured) throw new Error('Backup changed.');
      reserve(backupDir, minimum, payload);
      const result = rehearseBackup(folder, backupDir);
      current();
      assertCurrent();
      const item = { ...result, name: basename(folder), createdAt, verifiedAt: clock() };
      registry.register(item, captured);
      inventory();
      if (status.latest?.name !== item.name) throw new Error('Unexpected backup order.');
      backup.lastSuccess = item.verifiedAt;
      if (prune && !check.error && !retention.invalid && retention.excess) {
        save('backup');
        progress('retention');
        inventory();
        if (retention.invalid || status.latest?.name !== item.name) throw new Error('Backup set changed.');
        const registered = new Map(entries.map(entry => [entry.name, entry]));
        registry.prune(keep, path => {
          current();
          assertCurrent();
          const copy = registered.get(basename(path));
          if (!copy) throw new Error('Unregistered backup.');
          rehearse(path, copy);
          assertCurrent();
        }, name => {
          audits.delete(name);
          save('backup');
        }, registered.keys());
      }
    });
    if (catalogError) backup.error = catalogError;
    if (catalog) {
      try {
        inventory();
      } catch {
        backup.error = 'catalog';
        status.latest = null;
      }
    }
    current();
    status.task = null;
    disk.data = diskSpace(data, minimum);
    if (backupDir && catalog) disk.backup = diskSpace(backupDir, minimum);
    status.state = check.error || backup.error || retention.invalid ? 'failed' : 'idle';
    return status;
  });
}
