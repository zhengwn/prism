import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { expect, onTestFinished, test } from 'vitest';
import type { MaintenanceStatus } from '../../packages/contracts/src/index.js';
import { Documents } from '../../packages/core/src/index.js';
import { backupStorage, openStorage, rehearseBackup, withMaintenanceState } from '../../packages/database/src/index.js';
import { Database } from '../../packages/database/src/sqlite.js';
import { maintenanceConfig } from '../../apps/server/src/maintenance-config.js';
import { runMaintenance } from '../../apps/server/src/maintenance-job.js';
import { startMaintenance } from '../../apps/server/dist/maintenance-service.js';

const hour = 3600_000;
const epoch = 1_700_000_000_000;

function fixture() {
  const root = fs.mkdtempDisposableSync(join(fs.realpathSync(tmpdir()), 'prism-automatic-'));
  const data = join(root.path, 'data');
  const web = join(root.path, 'web');
  const archive = join(root.path, 'archive');
  const storage = openStorage(data);
  const owner = 'owner';
  storage.auth.createOwner(owner, 'Example', 'disabled');
  const docs = new Documents(storage.documents);
  const upload = docs.attachments.upload(owner, { name: 'private.bin', id: randomUUID(), size: 5, offset: 0 }, Buffer.from('proof'));
  const page = docs.write(owner, null, { title: 'private-report', requestId: randomUUID(), baseVersion: 0, uploadIds: [upload.id] });
  const file = page.attachments![0]!;
  docs.write(owner, page.id, { baseVersion: 1, requestId: randomUUID(), removeAttachmentIds: [file.id] });
  onTestFinished(() => { docs.attachments.close(); storage.close(); root.remove(); });
  const config = (env: NodeJS.ProcessEnv) => maintenanceConfig(env, data, web);
  const settings = { PRISM_BACKUP_DIR: archive, PRISM_MIN_FREE_BYTES: '0', PRISM_BACKUP_KEEP: '1' };
  const stages: MaintenanceStatus['task'][] = [];
  function run(hours = 0, overrides = {}) {
    stages.length = 0;
    const result = runMaintenance(config({ ...settings, ...overrides }), s => stages.push(s.task), () => epoch + hours * hour);
    if (!result) throw new Error('Unexpected concurrent run');
    return result;
  }
  return { root: root.path, archive, settings, file, data, storage, config, run, stages };
}

test('scheduling is opt-in, strict and independent from the manual backup directory', () => {
  const { data, config, settings } = fixture();
  expect(runMaintenance(config({}), () => {})).toMatchObject({ state: 'disabled', latest: null });
  expect(fs.existsSync(join(data, 'maintenance.sqlite'))).toBe(false);
  const inspect = config({ PRISM_CHECK_INTERVAL_HOURS: '3', PRISM_MIN_FREE_BYTES: '0' });
  expect(runMaintenance(inspect, () => {})).toMatchObject({ state: 'idle', check: { intervalHours: 3 },
    backup: { intervalHours: 0, lastAttempt: null }, inspection: { schema: 16, files: 1, bytes: 5 } });
  expect(fs.existsSync(join(data, 'backups'))).toBe(false);
  for (const invalid of [
    { PRISM_BACKUP_DIR: '' }, { PRISM_BACKUP_DIR: 'relative' }, { PRISM_BACKUP_DIR: '/' },
    { PRISM_BACKUP_KEEP: '0' }, { PRISM_BACKUP_KEEP: '-1' }, { PRISM_BACKUP_KEEP: '1001' },
    { PRISM_BACKUP_INTERVAL_HOURS: '0' }, { PRISM_CHECK_INTERVAL_HOURS: '1.2' },
    { PRISM_CHECK_INTERVAL_HOURS: '8761' }, { PRISM_BACKUP_PRUNE: 'true' },
    { PRISM_MIN_FREE_BYTES: '9007199254740992' },
  ]) expect(() => config({ ...settings, ...invalid })).toThrow();
  expect(() => config({ PRISM_BACKUP_PRUNE: '1' })).toThrow();
});

test('only a rehearsed scheduled copy advances recovery, survives restart and permits opt-in pruning', () => {
  const { run, stages, archive, data, storage } = fixture();
  const manual = backupStorage(data, archive);
  const upgrade = backupStorage(data);
  const first = run();
  expect(stages).toEqual(['check', 'backup', 'rehearsal']);
  expect(first).toMatchObject({ state: 'idle', latest: { createdAt: epoch, verifiedAt: epoch, files: 1, bytes: 5 },
    backup: { intervalHours: 24, lastSuccess: epoch, nextAt: epoch + 24 * hour },
    retention: { count: 1, invalid: 0, keep: 1, prune: false, excess: 0 } });
  const original = join(archive, first.latest!.name);
  expect(rehearseBackup(original)).toEqual(first.inspection);
  expect(JSON.stringify(first)).not.toContain(data);
  expect(JSON.stringify(first)).not.toContain('private');
  storage.close();
  const reopened = openStorage(data);
  try {
    expect(run(23).latest).toEqual(first.latest);
    expect(stages).toEqual([]);
    const second = run(24);
    expect(second.retention).toMatchObject({ count: 2, excess: 1, prune: false });
    expect(stages).toEqual(['check', 'rehearsal', 'backup', 'rehearsal']);
    expect(fs.existsSync(original)).toBe(true);
    const next = run(24 * 8, { PRISM_BACKUP_PRUNE: '1' });
    expect(next.retention).toMatchObject({ count: 1, excess: 0, prune: true, invalid: 0 });
    expect(next.state).toBe('idle');
    expect(stages).toEqual(['check', 'rehearsal', 'backup', 'rehearsal', 'retention']);
    expect(fs.existsSync(original)).toBe(false);
    expect(fs.existsSync(join(archive, second.latest!.name))).toBe(false);
    for (const folder of [manual, upgrade, join(archive, next.latest!.name)]) {
      expect(rehearseBackup(folder)).toEqual(first.inspection);
    }
  } finally { reopened.close(); }
});

test('live attachment and index failures do not advance recovery or remove the preceding backup', () => {
  const { run, data, file, archive } = fixture();
  const first = run();
  const path = join(data, 'attachments', file.sha256);
  fs.writeFileSync(path, 'wrong');
  const failed = run(24, { PRISM_BACKUP_PRUNE: '1' });
  expect(failed).toMatchObject({ state: 'failed', check: { error: 'attachments', lastSuccess: epoch },
    backup: { error: 'attachments', lastSuccess: epoch }, latest: first.latest });
  expect(fs.readdirSync(archive)).toEqual([first.latest!.name]);
  fs.writeFileSync(path, 'proof');
  const db = new Database(join(data, 'prism.db'));
  try { db.exec('DELETE FROM search_rows'); } finally { db.close(); }
  const broken = run(48);
  expect(broken).toMatchObject({ state: 'failed', check: { error: 'index' }, backup: { error: 'index' }, latest: first.latest });
  expect(rehearseBackup(join(archive, first.latest!.name))).toEqual(first.inspection);
});

test('a disk reserve prevents writes and a failed directory check never inspects a protected location', () => {
  const { data, run, archive } = fixture();
  const unavailable = run(0, { PRISM_MIN_FREE_BYTES: String(Number.MAX_SAFE_INTEGER) });
  expect(unavailable).toMatchObject({ state: 'failed', check: { error: 'space' }, backup: { error: 'space' },
    disk: { data: { low: true }, backup: { low: true } }, latest: null });
  expect(fs.readdirSync(archive)).toEqual([]);
  const protectedDir = join(data, 'nested');
  expect(run(1, { PRISM_BACKUP_DIR: protectedDir })).toMatchObject({ state: 'failed', backup: { error: 'catalog' } });
  expect(fs.existsSync(protectedDir)).toBe(false);
});

test('a damaged historical copy is excluded, stops pruning and does not starve later audits', () => {
  const { run, archive, file } = fixture();
  const plan = { PRISM_BACKUP_INTERVAL_HOURS: '24', PRISM_CHECK_INTERVAL_HOURS: '1' };
  const first = run(0, plan);
  const second = run(24, plan);
  const path = join(archive, first.latest!.name, 'attachments', file.sha256);
  fs.writeFileSync(path, 'wrong');
  const damaged = run(25, plan);
  expect(damaged).toMatchObject({ state: 'failed', check: { error: 'rehearsal' }, retention: { invalid: 1 } });
  expect(damaged.latest?.name).toBe(second.latest?.name);
  expect(run(26, plan).latest?.verifiedAt).toBe(epoch + 26 * hour);
  const third = run(48, { ...plan, PRISM_BACKUP_PRUNE: '1' });
  expect(third.retention.invalid).toBe(1);
  expect(fs.readdirSync(archive)).toHaveLength(3);
  expect(fs.readFileSync(path, 'utf8')).toBe('wrong');
});

test('a replaced or missing archive cannot remain the reported recovery point', () => {
  const { run, archive } = fixture();
  const first = run();
  const latest = run(24);
  fs.renameSync(join(archive, latest.latest!.name), join(archive, 'aside'));
  expect(run(25)).toMatchObject({ state: 'failed', latest: { name: first.latest!.name },
    retention: { invalid: 1, count: 1 } });
  expect(fs.existsSync(join(archive, 'aside'))).toBe(true);
});

test.each(['absent', 'replaced'])('an established backup root cannot redirect a later copy when %s', mode => {
  const { run, root, archive } = fixture();
  const first = run();
  const offline = join(root, 'unmounted');
  fs.renameSync(archive, offline);
  if (mode === 'replaced') fs.mkdirSync(archive);
  const unavailable = run(24, { PRISM_BACKUP_PRUNE: '1' });
  expect(unavailable).toMatchObject({ state: 'failed', latest: null,
    backup: { error: 'catalog', lastSuccess: first.backup.lastSuccess } });
  if (mode === 'replaced') {
    expect(fs.readdirSync(archive)).toEqual([]);
    fs.rmdirSync(archive);
  } else expect(fs.existsSync(archive)).toBe(false);
  fs.renameSync(offline, archive);
  expect(run(25).latest).toEqual(first.latest);
  expect(run(48).retention.count).toBe(2);
});

test('a vanished registration cannot lower the retention count or silently authorize pruning', () => {
  const { run, root, data, archive } = fixture();
  const first = run();
  const second = run(24);
  const base = join(data, 'automatic-backups');
  const catalog = join(base, fs.readdirSync(base)[0]!);
  const record = join(catalog, second.latest!.name + '.json');
  const saved = join(root, 'saved');
  fs.renameSync(record, saved);
  const lost = run(25);
  expect(lost).toMatchObject({ state: 'failed', latest: { name: first.latest!.name }, retention: { invalid: 1 } });
  expect(run(48, { PRISM_BACKUP_PRUNE: '1' }).retention.invalid).toBe(1);
  expect(fs.readdirSync(archive)).toHaveLength(3);
  fs.renameSync(saved, record);
  expect(run(49).retention).toMatchObject({ count: 3, invalid: 0 });
  expect(run(72, { PRISM_BACKUP_PRUNE: '1' }).retention).toMatchObject({ count: 1, invalid: 0 });
  expect(run(73).state).toBe('idle');
});

test('a missing new registration at retention time cannot make a previous copy the pruning anchor', () => {
  const { run, root, data, archive, settings, config } = fixture();
  const plan = { ...settings, PRISM_CHECK_INTERVAL_HOURS: '0' };
  run(0, plan);
  run(24, plan);
  const result = runMaintenance(config({ ...plan, PRISM_BACKUP_PRUNE: '1' }), status => {
    if (status.task !== 'retention') return;
    const base = join(data, 'automatic-backups');
    const folder = join(base, fs.readdirSync(base)[0]!);
    fs.renameSync(join(folder, status.latest!.name + '.json'), join(root, 'unregistered'));
  }, () => epoch + 48 * hour);
  expect(result).toMatchObject({ state: 'failed', retention: { invalid: 1 } });
  expect(fs.readdirSync(archive)).toHaveLength(3);
});

test('task history is not recreated over a missing state file with an orphan journal', () => {
  const { data } = fixture();
  const state = join(data, 'maintenance.sqlite');
  fs.writeFileSync(state + '-journal', 'unfinished');
  expect(() => withMaintenanceState(data, 'exercise', () => null)).toThrow();
  expect(fs.existsSync(state)).toBe(false);
  expect(fs.readFileSync(state + '-journal', 'utf8')).toBe('unfinished');
});

test('losing the schedule must not requalify a failed backup or authorize a fresh cleanup run', () => {
  const { data, run, archive, file } = fixture();
  const first = run();
  fs.writeFileSync(join(archive, first.latest!.name, 'attachments', file.sha256), 'wrong');
  expect(run(1, { PRISM_CHECK_INTERVAL_HOURS: '1' }).latest).toBeNull();
  const state = join(data, 'maintenance.sqlite');
  fs.renameSync(state, state + '.saved');
  expect(() => run(2, { PRISM_CHECK_INTERVAL_HOURS: '0', PRISM_BACKUP_PRUNE: '1' })).toThrow();
  expect(fs.existsSync(state)).toBe(false);
  expect(fs.readdirSync(archive)).toEqual([first.latest!.name]);
  fs.renameSync(state + '.saved', state);
  expect(run(2).latest).toBeNull();
});

test('a manual copy substituted between publication and rehearsal never enters the automatic catalog', () => {
  const { data, root, archive, settings, config, run } = fixture();
  const manual = backupStorage(data, join(root, 'manual'));
  const options = { PRISM_CHECK_INTERVAL_HOURS: '0', PRISM_BACKUP_PRUNE: '1' };
  let swapped = '';
  const result = runMaintenance(config({ ...settings, ...options }), status => {
    if (status.task !== 'rehearsal') return;
    swapped = join(archive, fs.readdirSync(archive)[0]!);
    fs.renameSync(swapped, join(root, 'moved'));
    fs.renameSync(manual, swapped);
  }, () => epoch);
  expect(result).toMatchObject({ state: 'failed', latest: null, backup: { error: 'rehearsal', lastSuccess: null } });
  expect(run(24, options).retention.count).toBe(1);
  expect(run(48, options).retention.count).toBe(1);
  expect(rehearseBackup(swapped)).toMatchObject({ files: 1, bytes: 5 });
});

test('a failed rehearsal stays excluded after an absent copy reappears until it passes again', () => {
  const { run, root, archive, file } = fixture();
  const plan = { PRISM_CHECK_INTERVAL_HOURS: '1' };
  const first = run(0, plan);
  const folder = join(archive, first.latest!.name);
  const content = join(folder, 'attachments', file.sha256);
  fs.writeFileSync(content, 'wrong');
  expect(run(1, plan).latest).toBeNull();
  fs.renameSync(folder, join(root, 'aside'));
  expect(run(2, plan).retention.invalid).toBe(1);
  fs.renameSync(join(root, 'aside'), folder);
  const pending = run(2, plan);
  expect(pending.retention.invalid).toBe(1);
  expect(pending.latest).toBeNull();
  fs.writeFileSync(content, 'proof');
  const retry = run(3, plan);
  expect(retry.latest?.verifiedAt).toBe(epoch + 3 * hour);
  expect(retry.retention.invalid).toBe(0);
});

test('a changed data directory at the start of a task cannot publish another instance', () => {
  const { config, data, settings, root, archive } = fixture();
  const plan = config({ ...settings, PRISM_CHECK_INTERVAL_HOURS: '0' });
  const aside = join(root, 'original');
  const clone = join(root, 'replacement');
  openStorage(clone).close();
  try {
    expect(() => runMaintenance(plan, () => {
      fs.renameSync(data, aside);
      fs.renameSync(clone, data);
    })).toThrow();
    expect(fs.readdirSync(archive)).toEqual([]);
  } finally {
    fs.renameSync(data, clone);
    fs.renameSync(aside, data);
  }
});

test('the scheduling lock is independent of live writes and records interruptions across startup', () => {
  const { data, config, settings, run } = fixture();
  const plan = config(settings);
  expect(() => runMaintenance(plan, status => {
    expect(status.task).toBe('check');
    expect(runMaintenance(plan, () => {})).toBeUndefined();
    expect(backupStorage(data)).toBeTruthy();
    throw new Error('interrupted run');
  }, () => epoch)).toThrow('interrupted run');
  expect(run(1).check).toMatchObject({ error: 'interrupted', lastSuccess: null });
  expect(run(24).check.error).toBeNull();
  expect(withMaintenanceState(data, 'test', (_, save) => {
    save('private');
    return withMaintenanceState(data, 'test', () => 'unexpected');
  })).toBeUndefined();
  expect(withMaintenanceState(data, 'test', previous => previous)).toBe('private');
});

test('a process exit in retention keeps the new recovery point and an interruption alert on restart', () => {
  const { run, archive, data, config, settings } = fixture();
  const plan = { PRISM_CHECK_INTERVAL_HOURS: '0', PRISM_BACKUP_PRUNE: '1' };
  run(0, plan);
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { runMaintenance } from './apps/server/dist/maintenance-job.js';
    runMaintenance(JSON.parse(process.argv[1]), status => {
      if (status.task === 'retention') process.exit(23);
    }, () => ${epoch + 24 * hour});
  `, JSON.stringify(config({ ...settings, ...plan }))], { timeout: 10000 });
  expect(child.status).toBe(23);
  expect(fs.readdirSync(archive)).toHaveLength(2);
  const after = run(25, plan);
  expect(after).toMatchObject({ state: 'failed', latest: { createdAt: epoch + 24 * hour },
    backup: { error: 'interrupted' }, retention: { excess: 1, invalid: 0 } });
  expect(run(48, plan)).toMatchObject({ state: 'idle', retention: { count: 1 } });
  expect(fs.existsSync(join(data, 'prism.db'))).toBe(true);
});

test('disabling checks does not clear a failed inspection or give permission to prune', () => {
  const { run, archive } = fixture();
  run(0);
  const low = run(24, { PRISM_MIN_FREE_BYTES: String(Number.MAX_SAFE_INTEGER) });
  expect(low.check.error).toBe('space');
  const paused = run(48, { PRISM_BACKUP_PRUNE: '1', PRISM_CHECK_INTERVAL_HOURS: '0' });
  expect(paused.check).toMatchObject({ intervalHours: 0, error: 'space', nextAt: null });
  expect(fs.readdirSync(archive)).toHaveLength(2);
  const current = run(72, { PRISM_BACKUP_PRUNE: '1' });
  expect(current.check.error).toBeNull();
  expect(current.retention.count).toBe(1);
});

test('a lost lock file during an active run stops publication and leaves the replacement untouched', () => {
  const { data, config, settings, archive } = fixture();
  const file = join(data, 'maintenance.sqlite');
  expect(() => runMaintenance(config({ ...settings, PRISM_CHECK_INTERVAL_HOURS: '0' }), () => {
    fs.renameSync(file, file + '.saved');
    fs.writeFileSync(file, 'replacement');
  }, () => epoch)).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('replacement');
  expect(fs.readdirSync(archive)).toEqual([]);
});

test('clock rollback cannot generate duplicate backups ahead of the recorded deadline', () => {
  const { run, stages, archive } = fixture();
  const first = run(3);
  const skew = run(2);
  expect(stages).toEqual([]);
  expect(skew.latest).toEqual(first.latest);
  expect(skew.backup.nextAt).toBe(first.backup.nextAt);
  expect(fs.readdirSync(archive)).toHaveLength(1);
});

test('compiled worker checks readiness and shutdown waits for a complete backup without blocking the app', async () => {
  const { config, settings, archive } = fixture();
  const idle = startMaintenance(config(settings), () => false);
  await idle.stop();
  expect(fs.existsSync(archive)).toBe(false);
  const job = startMaintenance(config(settings), () => true);
  await job.stop();
  const status = job.status();
  expect(status).toMatchObject({ state: 'idle', check: { error: null }, backup: { error: null }, retention: { count: 1 } });
  expect(fs.existsSync(join(archive, status.latest!.name, 'sha256'))).toBe(true);
});

test('offline check and rehearsal commands take no credentials and never start a restored instance', () => {
  const { data, root } = fixture();
  const copy = backupStorage(data);
  const invoke = (...args: string[]) => spawnSync(process.execPath, ['apps/server/dist/maintenance.js', ...args],
    { encoding: 'utf8', env: { PRISM_SERVER_DATA_DIR: data } });
  for (const args of [['check'], ['rehearse', copy]]) {
    const result = invoke(...args);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schema: 16, files: 1, bytes: 5 });
  }
  const bad = invoke('rehearse', join(root, 'private-backup-name'));
  expect(bad.status).not.toBe(0);
  expect(bad.stderr).not.toContain('private-backup-name');
  expect(fs.existsSync(join(root, 'private-backup-name'))).toBe(false);
});
