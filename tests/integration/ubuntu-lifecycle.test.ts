import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';

// Two installations share one simulated daemon. Run the real shell and
// renderer, but never pass PRISM_PROVISION to the host Node process.
const docker = String.raw`
echo "$*" >> "$STATE/calls"
for last; do
  case "$last" in
    PRISM_ROUTE_ID=*) export "$last" ;;
    type=bind,source=*,target=/input,readonly) echo "$last" | cut -d, -f2 | cut -d= -f2- > "$STATE/source" ;;
  esac
done
case "$1 $2" in
  'context inspect') if [ "$FAIL" = remote ]; then echo ssh://synthetic; else echo unix:///synthetic; fi ;;
  'version --format') echo "linux/$ARCH" ;;
  'image inspect') echo image ;;
  'inspect --format') echo 'healthy image' ;;
  'volume inspect') cat "$STATE/$last" ;;
  'volume ls') cd "$STATE"; for name in *_verification-data; do if [ -f "$name" ]; then echo "$name"; fi; done ;;
  'volume create')
    if [ "$#" = 2 ]; then echo stage
    elif [ ! -f "$STATE/$last" ]; then
      echo "$4" | cut -d= -f2 > "$STATE/$last"
      case "$last" in *_verification-data) test "$FAIL" != lost-reply ;; esac
    fi ;;
  'volume rm') test "$last" = stage ;;
  'compose version') : ;;
  'compose up') test "$3" = --help; echo '--wait-timeout' ;;
  'run '*)
    case "$*" in
      *--input-type=module*) while [ "$1" != '-' ]; do shift; done; shift
        exec "$NODE" --input-type=module - "$@" ;;
      *target=/input,readonly*) : ;;
      *'rehearse /snapshot') test -s "$(cat "$STATE/source")/attachments/example"; echo '{"schema":16,"files":3}' ;;
      *) exit 91 ;;
    esac ;;
  'compose '*)
    case "$*" in
      *'config --quiet') : ;;
      *' up -d'*) test "$FAIL" != startup; touch "$STATE/running" ;;
      *' ps --status running '*) if [ -f "$STATE/running" ]; then echo "$last-container"; fi ;;
      *' restore /snapshot '*) test "$FAIL" != restore; echo restored >> "$STATE/restores" ;;
      *' backup') echo /data/instance/backups/synthetic ;;
      *' cat /data/instance/backups/synthetic/sha256') echo synthetic ;;
      *' rehearse '*) echo '{"schema":16,"files":3}' ;;
      *' cp '*)
        echo synthetic > "$last/snapshot.sqlite"
        if [ "$FAIL" = mismatch ]; then echo other; else echo synthetic; fi > "$last/sha256"
        if [ "$FAIL" != incomplete ]; then mkdir "$last/attachments"; echo synthetic > "$last/attachments/example"; fi ;;
      *) exit 92 ;;
    esac ;;
  *) exit 93 ;;
esac`;

const curl = String.raw`
case "$*" in
  */health)
    route=$(sed -n 's/^    "routeId": "\([^"]*\)".*/\1/p' compose.yaml)
    if [ "$FAIL" = stale ]; then route=old; fi
    printf 'X-Prism-Gateway: %s\r\n\r\n{"service":"prism","status":"ok"}' "$route" ;;
  */mcp) echo 404 ;;
  */session) echo '{"state":"anonymous"}' ;;
  *) exit 94 ;;
esac`;

function fixture() {
  const state = mkdtempSync(join(realpathSync(tmpdir()), 'prism-cli-'));
  onTestFinished(() => rmSync(state, { recursive: true, force: true }));
  const tool = (name: string, body: string) =>
    writeFileSync(join(state, name), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o700 });
  tool('docker', docker);
  tool('curl', curl);
  tool('flock', 'exit 0');
  if (process.platform === 'darwin') {
    tool('stat', 'if [ "$2" = %h ]; then exec /usr/bin/stat -f %l "$3"; fi; exec /usr/bin/stat -f %Lp "$3"');
    tool('realpath', 'test -d "$2" && cd -P "$2" && pwd -P');
    if (!existsSync('/sbin/sha256sum')) tool('sha256sum', 'exec /usr/bin/shasum -a 256 "$@"');
  }
  function kit() {
    const home = mkdtempSync(join(state, 'home-'));
    const project = readFileSync('deploy/ubuntu/prism.sh', 'utf8').match(/^project=(.+)$/m)![1]!;
    const cwd = join(home, project);
    mkdirSync(cwd);
    const arch = process.arch === 'x64' ? 'amd64' : 'arm64';
    for (const name of ['prism.sh', 'configure.mjs']) copyFileSync(join('deploy/ubuntu', name), join(cwd, name));
    for (const name of ['README.md', 'REVISION', 'image.tar.gz']) writeFileSync(join(cwd, name), 'synthetic');
    writeFileSync(join(cwd, 'architecture'), arch);
    writeFileSync(join(cwd, 'image.id'), 'image\n');
    const digest = (name: string) => createHash('sha256').update(readFileSync(join(cwd, name))).digest('hex');
    const sums = readdirSync(cwd).map(name => digest(name) + '  ' + name);
    writeFileSync(join(cwd, 'CONTENTS.sha256'), sums.join('\n') + '\n');
    const installer = readFileSync('deploy/ubuntu/install.sh', 'utf8')
      .replaceAll(/__\w+_MANIFEST__/g, digest('CONTENTS.sha256'))
      .replaceAll(/__\w+_SHA256__/g, '0'.repeat(64));
    function run(args: string[], fail = '') {
      writeFileSync(join(state, 'calls'), '');
      const install = args[0] === 'install';
      const argv = install ? ['-s', '--', ...args.slice(1)] : ['prism.sh', ...args];
      // Also exercise Ubuntu's default shell on macOS where dash is available.
      const shell = !install && existsSync('/bin/dash') ? '/bin/dash' : '/bin/sh';
      const result = spawnSync(shell, argv, {
        cwd: install ? home : cwd, input: install ? installer : '', encoding: 'utf8', timeout: 10000,
        env: { PATH: state + ':/usr/bin:/bin:/sbin', NODE: process.execPath, HOME: home, STATE: state, ARCH: arch, FAIL: fail },
      });
      const calls = readFileSync(join(state, 'calls'), 'utf8');
      expect(result.status, result.stderr + calls).toBe(fail ? 1 : 0);
      return { ...result, calls };
    }
    return { cwd, run, volume: join(state, project + '_verification-data') };
  }
  return { state, kit };
}

test('two homes sharing one daemon cannot silently reuse volumes', { timeout: 15_000 }, () => {
  const { kit } = fixture();
  const first = kit();
  first.run(['install']);
  const other = kit();
  const blocked = other.run(['install', '--proxy', 'prism.test'], 'foreign');
  expect(blocked.stderr).toContain('其他安装目录');
  expect(blocked.calls).not.toContain(' up -d');
  first.run(['install']);
});

test('both entry points reject a remote Docker context before changing any volumes', () => {
  const { run } = fixture().kit();
  for (const command of ['install', 'up', 'down']) {
    const blocked = run([command], 'remote');
    expect(blocked.stderr).toContain('Docker Unix socket');
    expect(blocked.calls).not.toMatch(/volume | up -d| down/);
  }
});

test('a saved configuration cannot start a new empty volume when its data volume is missing', () => {
  const { run, volume } = fixture().kit();
  run(['up']);
  rmSync(volume);
  const blocked = run(['up'], 'missing');
  expect(blocked.stderr).toContain('部署卷不可用');
  expect(blocked.calls).not.toMatch(/volume create| up -d/);
});

test('a lost volume creation reply preserves the original settings on retry', { timeout: 15_000 }, () => {
  const { run, cwd } = fixture().kit();
  const interrupted = run(['up', '--proxy', 'prism.test'], 'lost-reply');
  expect(interrupted.calls).not.toContain(' up -d');
  const pending = readFileSync(join(cwd, '.compose.pending'), 'utf8');
  expect(run(['up', '--port', '19000'], 'conflict').calls).not.toContain(' up -d');
  expect(run(['up']).calls).toContain(' up -d');
  expect(readFileSync(join(cwd, 'compose.yaml'), 'utf8')).toBe(pending);
});

test('an existing volume cannot be reconfigured from scratch after compose.yaml is lost', () => {
  const { run, cwd } = fixture().kit();
  run(['up']);
  rmSync(join(cwd, 'compose.yaml'));
  const blocked = run(['up', '--proxy', 'prism.test'], 'missing');
  expect(blocked.stderr).toContain('缺少 compose.yaml');
  expect(blocked.calls).not.toMatch(/volume create| up -d/);
});

test('a mistaken restore can be cancelled only before any data volume or configuration exists', () => {
  const { run, cwd, volume } = fixture().kit();
  run(['up', '--restore'], 'typo');
  const marker = join(cwd, '.restore-pending');
  for (const file of [volume, join(cwd, 'compose.yaml')]) {
    writeFileSync(file, 'synthetic');
    expect(run(['cancel-restore'], 'blocked').stderr).toContain('不能取消恢复');
    expect(existsSync(marker)).toBe(true);
    rmSync(file);
  }
  run(['cancel-restore']);
  expect(existsSync(marker)).toBe(false);
  run(['up']);
});

test('rehearsal and restore failures block startup, and startup retries preserve restored data', { timeout: 20_000 }, () => {
  const { state, kit } = fixture();
  const { run, cwd } = kit();
  const source = join(state, 'snapshot');
  mkdirSync(source);
  for (const name of ['snapshot.sqlite', 'sha256']) writeFileSync(join(source, name), 'synthetic');
  const restore = ['up', '--restore', source, '--proxy', 'prism.test'];
  const failed = run(restore, 'rehearsal');
  expect(failed.calls).toContain('rehearse /snapshot');
  expect(failed.calls).not.toContain('volume create --label');
  expect(existsSync(join(cwd, '.restore-pending'))).toBe(true);
  expect(run(['up'], 'pending').calls).not.toContain(' up -d');
  mkdirSync(join(source, 'attachments'));
  writeFileSync(join(source, 'attachments/example'), 'synthetic');
  const interrupted = run(restore, 'restore');
  expect(interrupted.calls).toContain(' restore /snapshot ');
  expect(interrupted.calls).not.toContain(' up -d');
  expect(existsSync(join(cwd, '.restore-pending'))).toBe(true);
  expect(run(['up'], 'pending').stderr).toContain('上次恢复未完成');
  expect(run(restore, 'startup').calls).toContain(' up -d');
  expect(existsSync(join(cwd, '.restore-pending'))).toBe(false);
  expect(run(restore, 'duplicate').stderr).toContain('去掉 --restore');
  run(['up']);
  expect(readFileSync(join(state, 'restores'), 'utf8')).toBe('restored\n');
});

test('backup publishes a verified directory only after the copied snapshot passes rehearsal', { timeout: 15_000 }, () => {
  const { cwd, run } = fixture().kit();
  run(['up']);
  const verified = () => readdirSync(join(cwd, 'backups')).filter(name => name.startsWith('verified.'));
  const incomplete = run(['backup'], 'incomplete');
  expect(incomplete.calls).toContain('rehearse /snapshot');
  expect(run(['backup'], 'mismatch').stderr).toContain('卷外备份与原快照不符');
  expect(verified()).toEqual([]);
  const complete = run(['backup']);
  expect(verified()).toHaveLength(1);
  expect(complete.stdout).toContain(join(cwd, 'backups', verified()[0]!));
});

test('doctor checks the local service and identifies stale host proxy routes', { timeout: 15_000 }, () => {
  const { run } = fixture().kit();
  run(['up', '--proxy', 'prism.test'], 'startup');
  expect(run(['doctor'], 'stopped').stderr).toContain('容器未运行');
  run(['up']);
  expect(run(['doctor'], 'stale').stderr).toContain('未指向当前网关');
  run(['doctor']);
});

test('reusing saved HTTPS settings rechecks the replacement key before starting', { timeout: 15_000 }, () => {
  const { state, kit } = fixture();
  const { run } = kit();
  const key = join(state, 'privkey.pem');
  writeFileSync(key, 'synthetic', { mode: 0o600 });
  writeFileSync(join(state, 'fullchain.pem'), 'synthetic');
  run(['up', '--https', 'prism.test', '--cert-dir', state]);
  chmodSync(key, 0o644);
  const blocked = run(['up'], 'key');
  expect(blocked.stderr).toContain('私钥权限');
  expect(blocked.calls).not.toContain(' up -d');
});
