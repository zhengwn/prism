import { lstatSync, statfsSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { DiskSpace, MaintenanceRun, MaintenanceStatus } from '@prism/contracts';

const gib = 1024 ** 3;
const year = 24 * 365;
export type MaintenanceConfig = {
  data: string;
  identity: string;
  backupDir: string | null;
  excluded: string[];
  backupHours: number;
  checkHours: number;
  minimum: number;
  keep: number;
  prune: boolean;
};

export function instanceIdentity(data: string) {
  const folder = lstatSync(data, { bigint: true });
  const file = lstatSync(join(data, 'prism.db'), { bigint: true });
  if (!folder.isDirectory() || !file.isFile() || file.nlink !== 1n) throw new Error('Invalid maintenance data directory.');
  return [folder.dev, folder.ino, file.dev, file.ino].join(':');
}

export function maintenanceConfig(env: NodeJS.ProcessEnv, data: string, webRoot: string): MaintenanceConfig {
  function number(key: string, fallback: number, min: number, max: number) {
    const raw = env[key];
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!/^(0|[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new Error('Invalid ' + key);
    }
    return value;
  }
  const dir = env.PRISM_BACKUP_DIR;
  if (dir !== undefined && (!isAbsolute(dir) || dirname(resolve(dir)) === resolve(dir))) {
    throw new Error('Use an absolute PRISM_BACKUP_DIR outside service directories.');
  }
  if (!dir && ['PRISM_BACKUP_INTERVAL_HOURS', 'PRISM_BACKUP_KEEP', 'PRISM_BACKUP_PRUNE'].some(k => env[k] !== undefined)) {
    throw new Error('Configure PRISM_BACKUP_DIR before backup options.');
  }
  const checkHours = number('PRISM_CHECK_INTERVAL_HOURS', dir ? 24 : 0, 0, year);
  const excluded = [data, webRoot];
  if (env.PRISM_EXPORT_DIR) excluded.push(resolve(env.PRISM_EXPORT_DIR));
  return {
    data, identity: dir || checkHours ? instanceIdentity(data) : '', excluded,
    backupDir: dir ? resolve(dir) : null,
    backupHours: dir ? number('PRISM_BACKUP_INTERVAL_HOURS', 24, 1, year) : 0, checkHours,
    keep: number('PRISM_BACKUP_KEEP', 7, 1, 1000),
    prune: number('PRISM_BACKUP_PRUNE', 0, 0, 1) === 1,
    minimum: number('PRISM_MIN_FREE_BYTES', gib, 0, Number.MAX_SAFE_INTEGER),
  };
}

export function diskSpace(path: string, minimum: number): DiskSpace | null {
  try {
    const { bsize, blocks, bavail } = statfsSync(path, { bigint: true });
    const bytes = (count: bigint) => Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Number(count * bsize)));
    const available = bytes(bavail);
    return { available, total: bytes(blocks), low: available < minimum };
  } catch {
    return null;
  }
}

export function maintenanceStatus(config?: MaintenanceConfig): MaintenanceStatus {
  const run = (intervalHours = 0): MaintenanceRun =>
    ({ intervalHours, lastAttempt: null, lastSuccess: null, nextAt: null, error: null });
  const minimum = config?.minimum ?? gib;
  return {
    state: config?.backupHours || config?.checkHours ? 'idle' : 'disabled', task: null,
    check: run(config?.checkHours), backup: run(config?.backupHours), latest: null, inspection: null,
    retention: { keep: config?.keep ?? 7, prune: config?.prune ?? false, count: 0, excess: 0, invalid: 0 },
    disk: { minimum, data: config ? diskSpace(config.data, minimum) : null, backup: null },
  };
}
