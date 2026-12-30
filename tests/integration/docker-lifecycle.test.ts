import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';

// Two installations share one simulated daemon. Run the real shell and
// renderer, but never pass PRISM_PROVISION to the host Node process.
const docker = String.raw`
echo "$*" >> "$STATE/calls"
for last; do
  case "$last" in
    PRISM_ROUTE_ID=*) export "$last" ;;
    type=bind,*,target=/input,readonly)
      python3 -I -B -c '
import csv, sys
_, source, _, _ = next(csv.reader([sys.argv[1]], strict=True))
assert source.startswith("source=")
print(source.removeprefix("source="))
' "$last" > "$STATE/source" ;;
  esac
done
case "$1 $2" in
  'context inspect') if [ "$FAIL" = remote ]; then echo ssh://synthetic; else echo unix:///synthetic; fi ;;
  'version --format')
    case "$FAIL" in
      daemon) exit 1 ;;
      architecture) echo linux/arm ;;
      windows) echo windows/amd64 ;;
      *) echo "linux/$ARCH" ;;
    esac ;;
  'image inspect') echo image ;;
  'inspect --format') echo 'healthy image' ;;
  'volume inspect')
    if [ "$FAIL" = inspect-once ] && [ ! -f "$STATE/inspected" ]; then touch "$STATE/inspected"; exit 1; fi
    cat "$STATE/$last" ;;
  'volume ls')
    test "$FAIL" != unavailable
    cd "$STATE"; for name in *_verification-data; do if [ -f "$name" ]; then echo "$name"; fi; done ;;
  'volume create')
    if [ "$#" = 2 ]; then echo stage
    elif [ ! -f "$STATE/$last" ]; then
      case "$last" in *_verification-data) test "$FAIL" != before-data ;; esac
      echo "$4" | cut -d= -f2 > "$STATE/$last"
      case "$last" in *_verification-data) test "$FAIL" != lost-reply ;; esac
    fi ;;
  'volume rm') test "$last" = stage ;;
  'compose version') test "$FAIL" != no-compose; echo 'Docker Compose version v5.0.0' ;;
  'compose up')
    test "$3" = --help
    if [ "$FAIL" = no-wait ]; then echo '--wait-timeout-other'
    else echo '      --wait-timeout int   Maximum duration'; fi ;;
  'run '*)
    case "$*" in
      *--input-type=module*) while [ "$1" != '-' ]; do shift; done; shift
        cd "$IMAGE"
        exec "$NODE" --input-type=module - "$@" ;;
      *'cat /run/prism-gateway/prism.'*) sed -n 's/^    "routeId": "\([^"]*\)".*/X-Prism-Gateway \1/p' compose.yaml ;;
      *target=/input,readonly*'cat /stage/sha256')
        if [ "$FAIL" = staged-mismatch ]; then printf '%064d\n' 0
        else cat "$(cat "$STATE/source")/sha256"; fi ;;
      *'rehearse /snapshot') test -s "$(cat "$STATE/source")/attachments/example"; echo '{"schema":16,"files":3}' ;;
      *':/data:ro'*'receipt=.prism-restore-sha256'*)
        if [ -f "$STATE/receipt" ]; then cmp -s "$STATE/receipt" "$(cat "$STATE/source")/sha256"; fi ;;
      *) exit 91 ;;
    esac ;;
  'compose '*)
    case "$*" in
      *'config --quiet') : ;;
      *' up -d'*) test "$FAIL" != startup; touch "$STATE/running" ;;
      *' ps --status running '*) if [ -f "$STATE/running" ]; then echo "$last-container"; fi ;;
      *' exec -T prism node -e '*)
        while [ "$1" != 'node' ]; do shift; done
        shift
        exec "$NODE" "$@" ;;
      *' restore /snapshot '*)
        test "$FAIL" != restore
        if [ -f "$STATE/receipt" ]; then cmp -s "$STATE/receipt" "$(cat "$STATE/source")/sha256"
        else echo restored >> "$STATE/restores"; fi ;;
      *'/owner.js setup') echo synthetic-code ;;
      *' backup') echo /data/instance/backups/synthetic ;;
      *' cat /data/instance/backups/synthetic/sha256') echo synthetic | sha256sum | cut -d' ' -f1 ;;
      *' rehearse '*) echo '{"schema":16,"files":3}' ;;
      *' cp '*)
        echo synthetic > "$last/snapshot.sqlite"
        if [ "$FAIL" = mismatch ]; then printf '%064d\n' 0
        else sha256sum < "$last/snapshot.sqlite" | cut -d' ' -f1; fi > "$last/sha256"
        if [ "$FAIL" != incomplete ]; then mkdir "$last/attachments"; echo synthetic > "$last/attachments/example"; fi ;;
      *) exit 92 ;;
    esac ;;
  *) exit 93 ;;
esac`;

const curl = String.raw`
origin() { sed -n 's/^    "origin": "\([^"]*\)".*/\1/p' compose.yaml; }
for url; do :; done
if [ "$url" = --version ]; then echo 'Protocols: http https'; exit 0; fi
printf '%s\n' "$url" >> "$STATE/probes"
case "$*" in
  *'-o /dev/null '*/health) : ;;
  */health)
    route=$(sed -n 's/^    "routeId": "\([^"]*\)".*/\1/p' compose.yaml)
    if [ "$FAIL" = stale ]; then route=old; fi
    printf 'X-Prism-Gateway: %s\r\n\r\n{"service":"prism","status":"ok"}' "$route" ;;
  */.well-known/oauth-protected-resource/mcp)
    server=$(origin)
    if [ "$FAIL" = other-issuer ]; then server=https://other.test; fi
    printf '{"resource":"%s/mcp","authorization_servers":["%s"]}|200' "$(origin)" "$server" ;;
  */.well-known/oauth-authorization-server)
    server=$(origin)
    registration=$server/register
    if [ "$FAIL" = bad-registration ]; then registration=https://other.test/register; fi
    printf '{"issuer":"%s","authorization_endpoint":"%s/auth","token_endpoint":"%s/token",' "$server" "$server" "$server"
    if [ "$FAIL" != no-registration ]; then printf '"registration_endpoint":"%s",' "$registration"; fi
    printf '"code_challenge_methods_supported":["S256"]}'
    if [ "$FAIL" = redirected-discovery ]; then printf '|302'; else printf '|200'; fi ;;
  */mcp)
    if grep -q '"mcp": "true"' compose.yaml; then
      if [ "$FAIL" != no-challenge ]; then
        printf 'WWW-Authenticate: Bearer resource_metadata="%s/.well-known/oauth-protected-resource/mcp"\r\n' "$(origin)"
      fi
      printf '|401'
    else printf '|404'; fi ;;
  *'-w |%{http_code} '*/session)
    case "$FAIL" in
      redirect) echo '{"state":"setup"}|302' ;;
      nested) echo '{"nested":{"state":"setup"}}|200' ;;
      temporary) echo '{"state":"setup","temporary":true}|200' ;;
      *) printf '{"state":"%s"}|200' "$SESSION" ;;
    esac ;;
  */session) printf '{"state":"%s"}' "$SESSION" ;;
  *) exit 94 ;;
esac`;

const previousManifests = {
  '57dccc4': '0724fbb974475eccd423ce72a474a270f815bc24a4cc337595442c25ab1db98b',
  '494c004': '1be746e530dfb381034f628d138fab2602be2951831c19ca0e17a7f8caac2fde',
  'cd8768b': '28e81a03df7a5b1ce64c6f3e7150d441172e51a1d52007330469ca775a845306',
  '4615e11': 'ad2261c1a85e8dac01de6009eb03ad87ad77e593a9cc4053b5a3c56116b4eb28',
  'bec1a73': '1261fe8e3dd6098fe5eef9d6dd981e6104eeea670b610e79eb21037f2c27fa87',
  '5301148': 'dbc3e4c368e3175d77dffaa435fb0dbd28236a819cfaf22b177548cfdca34641',
  '62fa070': 'ec4020e907dde89e4746bd1dc815477ea5f7494ca2c84a147673d825264e4106',
  '52e34ad': '1607419b426a2689c28055ed3767c620c9f7055257d222dd17c08bd9dc3fe4b3',
};

function fixture(session = 'anonymous', build: 'current' | keyof typeof previousManifests = 'current') {
  const state = mkdtempSync(join(realpathSync(tmpdir()), 'prism-cli-'));
  onTestFinished(() => rmSync(state, { recursive: true, force: true }));
  const tool = (name: string, body: string) =>
    writeFileSync(join(state, name), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o700 });
  tool('docker', docker);
  tool('curl', curl);
  tool('flock', 'exit 0');
  tool('ss', `if [ -f "$STATE/busy" ] && [ "$*" = "-H -ltn4 sport = :18788" ]; then
    echo "LISTEN 0 128 127.0.0.1:18788 0.0.0.0:*"
  fi`);
  if (process.platform === 'darwin') {
    tool('mv', 'if [ "$2" = --help ]; then exit 0; fi; if [ "$1" = -fT ]; then shift; fi; exec /bin/mv "$@"');
    tool('stat', `case "$2" in
      %h) exec /usr/bin/stat -f %l "$3" ;;
      %a) exec /usr/bin/stat -f %Lp "$3" ;;
      %d:%i) exec /usr/bin/stat -f '%d:%i' "$3" ;;
      %d:%i:%s:%Y:%Z) exec /usr/bin/stat -f '%d:%i:%z:%m:%c' "$3" ;;
      %y:%z) exec /usr/bin/stat -f '%Fm:%Fc' "$3" ;;
      *) exit 1 ;;
    esac`);
    tool('realpath', 'test -d "$2" && cd -P "$2" && pwd -P');
    if (!existsSync('/sbin/sha256sum')) tool('sha256sum', 'exec /usr/bin/shasum -a 256 "$@"');
  }
  function kit(homePrefix = 'home-') {
    const home = mkdtempSync(join(state, homePrefix));
    const project = readFileSync('deploy/docker/prism.sh', 'utf8').match(/^project=(.+)$/m)![1]!;
    const tag = readFileSync('deploy/docker/install.sh', 'utf8').match(/^ +tag=(.+)$/m)![1]!;
    const cwd = join(home, 'prism-' + tag);
    mkdirSync(cwd);
    const arch = process.arch === 'x64' ? 'amd64' : 'arm64';
    for (const name of ['prism.sh', 'configure.mjs']) copyFileSync(join('deploy/docker', name), join(cwd, name));
    for (const name of ['README.md', 'REVISION', 'image.tar.gz']) writeFileSync(join(cwd, name), 'synthetic');
    writeFileSync(join(cwd, 'architecture'), arch);
    writeFileSync(join(cwd, 'image.id'), 'image\n');
    const digest = (name: string) => createHash('sha256').update(readFileSync(join(cwd, name))).digest('hex');
    const sums = readdirSync(cwd).map(name => digest(name) + '  ' + name);
    writeFileSync(join(cwd, 'CONTENTS.sha256'), sums.join('\n') + '\n');
    const template = readFileSync('deploy/docker/install.sh', 'utf8');
    // Stand in for a historical manifest without storing a release image in Git.
    const manifest = digest('CONTENTS.sha256');
    const source = build === 'current' ? template : template.replace(previousManifests[build], manifest);
    const installer = source
      .replaceAll(/__\w+_MANIFEST__/g, build === 'current' ? manifest : '1'.repeat(64))
      .replaceAll(/__\w+_SHA256__/g, '0'.repeat(64));
    const env = {
      PATH: state + ':/usr/bin:/bin:/sbin', NODE: process.execPath, HOME: home, STATE: state,
      ARCH: arch, FAIL: '', SESSION: session, IMAGE: process.cwd(), KIT: cwd,
    };
    function run(args: string[], fail = '', answers?: string[] | 'detached') {
      writeFileSync(join(state, 'calls'), '');
      const install = args[0] === 'install' || args[0] === 'template';
      const argv = install
        ? ['-I', '-B', resolve('tests/helpers/installer-tty.py'), JSON.stringify(answers ?? null), ...args.slice(1)]
        : ['prism.sh', ...args];
      // Also exercise dash on macOS where available.
      const shell = existsSync('/bin/dash') ? '/bin/dash' : '/bin/sh';
      const result = spawnSync(install ? 'python3' : shell, argv, {
        cwd: install ? home : cwd, input: args[0] === 'template' ? template : install ? installer : '',
        encoding: 'utf8', timeout: 10000,
        env: {
          ...env, FAIL: fail, HOME: fail === 'home' ? 'relative' : home,
          ...(fail === 'tcp' ? { DOCKER_HOST: 'tcp://synthetic' } : {}),
          ARCH: fail === 'wrong-arch' ? (arch === 'amd64' ? 'arm64' : 'amd64') : arch,
        },
      });
      const calls = readFileSync(join(state, 'calls'), 'utf8');
      expect(result.status, result.stderr + result.stdout + calls).toBe(fail ? 1 : 0);
      return { ...result, calls };
    }
    const wizard = (answers: string[], args: string[] = [], fail = '') => run(['install', ...args], fail, answers);
    const compose = () => JSON.parse(readFileSync(join(cwd, 'compose.yaml'), 'utf8'));
    return { home, cwd, env, run, wizard, compose, volume: join(state, project + '_verification-data') };
  }
  return { state, kit, tool };
}

test('Linux Docker preflight works without a terminal, package digests, downloads or changes', () => {
  const { state, kit } = fixture();
  const { home, cwd, run } = kit();
  rmSync(cwd, { recursive: true });
  for (const entry of ['template', 'install']) {
    const check = run([entry, '--check']);
    expect(check.stdout).toMatch(/环境自检通过.*linux\/(amd64|arm64).*--wait-timeout/);
    expect(check.calls.trim().split('\n').map(line => line.split(' --format')[0])).toEqual([
      'context inspect', 'version', 'compose version', 'compose up --help',
    ]);
  }
  expect(run(['template', '--non-interactive'], 'unpublished').stderr).toContain('GitHub Release');
  expect(run(['install', '--help']).stdout).toMatch(/Linux Docker.*--check/s);
  for (const flags of [['--check', '--mcp'], ['--non-interactive', '--check'], ['--https', 'prism.test', '--check']]) {
    expect(run(['install', ...flags], 'mixed').calls).toBe('');
  }
  expect(readdirSync(home)).toEqual([]);
  expect(existsSync(join(state, 'probes'))).toBe(false);
});

test('the first menu checks the host with the same read-only probes as --check and exits', () => {
  const { state, kit } = fixture('setup');
  const { home, cwd, run, wizard } = kit();
  rmSync(cwd, { recursive: true });
  const cli = run(['install', '--check']);
  for (const result of [wizard(['5']), wizard(['6', '5'], ['--interactive']), run(['template'], '', ['5'])]) {
    expect(result.stdout).toContain('5) 仅检查环境并退出');
    expect(result.stdout.replaceAll('\r', '')).toContain(cli.stdout);
    expect(result.calls).toBe(cli.calls);
    expect(result.stdout).not.toMatch(/本机 Web 端口|请输入域名|数据来源|开始安装|首次设置码|synthetic-code/);
    expect(readdirSync(home)).toEqual([]);
  }
  expect(existsSync(join(state, 'probes'))).toBe(false);
  expect(wizard(['q']).calls).toBe('');
  expect(wizard(['5'], [], 'daemon').stdout).toContain('无法连接本机 Docker');
  expect(readdirSync(home)).toEqual([]);
});

test('check-only is available before opening an old kit, its lock or a pending restore', () => {
  const { home, cwd, wizard, run } = fixture('setup').kit();
  const probes = run(['install', '--check']).calls;
  writeFileSync(join(cwd, 'CONTENTS.sha256'), 'old build');
  // A pending configuration would normally require a Docker volume lookup.
  writeFileSync(join(cwd, '.compose.pending'), 'preserve pending');
  mkdirSync(join(cwd, '.restore-pending'));
  symlinkSync('unused', join(home, '.prism-v0-9-1.install.lock'));
  for (const saved of [false, true]) {
    if (saved) writeFileSync(join(cwd, 'compose.yaml'), 'preserve saved');
    const result = wizard(['5']);
    expect(result.stdout).toContain('5) 仅检查环境并退出');
    expect(result.stdout).toContain('环境自检通过');
    expect(result.stdout).not.toMatch(/提供原快照|按原配置继续|synthetic-code/);
    expect(result.calls).toBe(probes);
    expect(readFileSync(join(cwd, '.compose.pending'), 'utf8')).toBe('preserve pending');
    expect(readdirSync(join(cwd, '.restore-pending'))).toEqual([]);
  }
  expect(readFileSync(join(cwd, 'compose.yaml'), 'utf8')).toBe('preserve saved');
  expect(existsSync(join(home, 'unused'))).toBe(false);
});

test('returning to the deployment menu can still exit without taking an install lock', () => {
  const { home, cwd, wizard } = fixture().kit();
  const result = wizard(['1', '', '', 'r', '5']);
  expect(result.stdout).toContain('环境自检通过');
  expect(result.calls).not.toMatch(/volume |image |load | up -d/);
  expect(readdirSync(home)).toEqual([basename(cwd)]);
});

test.each(['menu-created', 'menu-replaced', 'menu-removed', 'menu-bound'])(
  'the first menu rejects a concurrent change before adopting another deployment (%s)', scenario => {
    const { home, cwd, wizard } = fixture('setup').kit();
    const config = (port: number) => JSON.stringify({
      mode: 'local', origin: 'http://127.0.0.1:' + port, mcp: 'false', oauth: 'false',
    }, null, 4);
    if (scenario !== 'menu-created') writeFileSync(join(cwd, 'compose.yaml'), config(18788));
    if (scenario === 'menu-bound') mkdirSync(join(cwd, '.restore-pending'));
    writeFileSync(join(cwd, 'replacement'), config(18789));
    const result = wizard(['1'], [], scenario);
    expect(result.stdout).toContain('配置或恢复状态已变化');
    expect(result.stdout).not.toMatch(/按原配置继续|本机 Web 端口|提供原快照|正在下载|首次设置码/);
    expect(result.calls).not.toMatch(/volume |image |load | up -d|owner\.js setup/);
    expect(readdirSync(home)).toEqual([basename(cwd)]);
  });

test('a same-size edit during the first prompt is detected even with whole-second file times', () => {
  const { kit, tool } = fixture();
  const { home, cwd, wizard } = kit();
  const file = join(cwd, 'compose.yaml');
  writeFileSync(file, JSON.stringify({
    mode: 'local', origin: 'http://127.0.0.1:18788', mcp: 'false', oauth: 'false',
  }, null, 4));
  // A file just saved in second 100. A new write in the same second would
  // produce identical metadata. Only waiting advances this simulated clock.
  tool('date', 'if [ -f "$STATE/tick" ]; then echo 101; else echo 100; fi');
  tool('sleep', 'test "$1" = 1 && touch "$STATE/tick"');
  tool('stat', `case "$2" in
    %h) echo 1 ;; %a) echo 600 ;; %d:%i) echo 1:2 ;;
    *) stamp=100
       if [ -f "$KIT/edited" ] && [ -f "$STATE/tick" ]; then stamp=101; fi
       echo "1:3:120:$stamp:$stamp" ;;
  esac`);
  const result = wizard(['1'], [], 'menu-in-place');
  expect(readFileSync(file, 'utf8')).toContain('18789');
  expect(result.stdout).toContain('配置或恢复状态已变化');
  expect(result.stdout).not.toContain('按原配置继续');
  expect(result.calls).not.toMatch(/volume | up -d|owner\.js setup/);
  expect(readdirSync(home)).toEqual([basename(cwd)]);
});

test.each(['skew', 'rollback'])('a same-second edit with clock %s invalidates the menu', clock => {
  const { kit, tool } = fixture();
  const { cwd, wizard, home } = kit();
  writeFileSync(join(cwd, 'compose.yaml'), JSON.stringify({
    mode: 'local', origin: 'http://127.0.0.1:18788', mcp: 'false', oauth: 'false',
  }, null, 4));
  tool('date', clock === 'skew' ? 'echo 102' : 'if [ -f "$KIT/edited" ]; then echo 100; else echo 101; fi');
  tool('stat', `case "$2" in
    %h) echo 1 ;; %a) echo 600 ;; %d:%i) echo 1:2 ;;
    %y:%z)
      if [ -f "$KIT/edited" ] && [ "${clock}" = skew ]; then echo 100.800:100.800
      else echo 100.300:100.300; fi ;;
    *) echo 1:3:120:100:100 ;;
  esac`);
  const result = wizard(['1'], [], 'menu-in-place');
  expect(readFileSync(join(cwd, 'compose.yaml'), 'utf8')).toContain('18789');
  expect(result.stdout).toMatch(/配置或恢复状态已变化|时钟回拨/);
  expect(result.stdout).not.toContain('按原配置继续');
  expect(readdirSync(home)).toEqual([basename(cwd)]);
});

test.each([
  ['before bundle verification', '100 120 110 110'],
  ['before showing the configuration', '100 100 120 110'],
])('the wizard rejects a partial clock rollback %s', (_, seconds) => {
  const { kit, tool } = fixture();
  const { home, cwd, wizard } = kit();
  // No saved files, so the four reads are capture, preflight and both rechecks.
  tool('date', `echo read >> "$STATE/times"
    set -- ${seconds}
    shift $(( $(wc -l < "$STATE/times") - 1 ))
    echo "$1"`);
  const result = wizard(['1', 'q'], [], 'rollback');
  expect(result.stdout).toContain('时钟回拨');
  expect(result.stdout).not.toContain('本机 Web 端口');
  expect(result.calls).not.toMatch(/volume |image |load | up -d/);
  expect(readdirSync(home)).toEqual([basename(cwd)]);
});

test('automatic resampling keeps the prior clock, explicit retry and check-only start fresh', () => {
  const { state, kit, tool } = fixture();
  const { cwd, wizard } = kit();
  writeFileSync(join(cwd, 'compose.yaml'), 'saved');
  tool('stat', 'case "$2" in %h) echo 1 ;; %a) echo 600 ;; %d:%i) echo 1:2 ;; %y:%z) exit 1 ;; *) echo 1:2:5:90:90 ;; esac');
  tool('sleep', 'touch "$STATE/tick"');
  tool('date', 'if [ -e "$STATE/tick" ]; then echo 100; else echo 120; fi');
  const retry = wizard(['r', 'q']);
  expect(retry.stdout).toMatch(/重新检查.*1\) 核对已有配置或恢复进度/s);
  expect(retry.calls).toBe('');
  rmSync(join(state, 'tick'));
  const check = wizard(['5']);
  expect(check.stdout).toMatch(/重新检查.*环境自检通过/s);
  expect(check.calls).not.toMatch(/volume |image |load | up -d/);
});

test('an unavailable menu offers a genuine retry, check-only and quit', { timeout: 10_000 }, () => {
  const { state, kit, tool } = fixture();
  const { home, cwd, wizard } = kit();
  writeFileSync(join(cwd, 'compose.yaml'), 'saved');
  tool('date', 'echo 100');
  tool('sleep', 'echo tick >> "$STATE/waits"');
  const blocked = wizard(['1', 'q']);
  expect(blocked.stdout).toContain('重新检查');
  expect(blocked.stdout).not.toContain('1) 核对已有配置或恢复进度');
  expect(blocked.calls).toBe('');
  expect(readFileSync(join(state, 'waits'), 'utf8')).toBe('tick\n');
  expect(wizard(['5']).stdout).toContain('环境自检通过');
  expect(wizard(['q']).calls).toBe('');
  // The first two samples fail. Only the user's retry sees a stable clock.
  tool('date', `echo tick >> "$STATE/samples"
    if [ "$(wc -l < "$STATE/samples")" -gt 2 ]; then echo ${Math.floor(Date.now() / 1000) + 60}; else echo 100; fi`);
  for (const key of ['r', '']) {
    writeFileSync(join(state, 'samples'), '');
    const result = wizard([key, 'q']);
    expect(result.stdout).toMatch(/重新检查.*1\) 核对已有配置或恢复进度/s);
    expect(result.calls).toBe('');
  }
  expect(readdirSync(home)).toEqual([basename(cwd)]);
});

test('a pending configuration committed during the volume lookup invalidates the first choice', () => {
  const { kit, tool } = fixture();
  const { home, cwd, wizard } = kit();
  writeFileSync(join(cwd, '.compose.pending'), 'pending');
  tool('docker', 'if [ "$1 $2" = "volume ls" ]; then mv "$KIT/.compose.pending" "$KIT/compose.yaml"; fi\n' + docker);
  const result = wizard(['1'], [], 'parallel-commit');
  expect(result.stdout).toContain('配置或恢复状态已变化');
  expect(result.stdout).not.toMatch(/按原配置继续|本机 Web 端口/);
  expect(readFileSync(join(cwd, 'compose.yaml'), 'utf8')).toBe('pending');
  expect(readdirSync(home)).toEqual([basename(cwd)]);
});

test('a verified previous build explains how to manage the original installation without running it', { timeout: 10_000 }, () => {
  const { home, cwd, wizard, run } = fixture('setup', '57dccc4').kit();
  const incomplete = wizard(['1'], [], 'previous');
  expect(incomplete.stdout).toContain('未找到完整的部署配置');
  expect(incomplete.stdout).not.toContain('sh prism.sh up');
  writeFileSync(join(cwd, 'compose.yaml'), 'saved');
  expect(wizard(['5']).stdout).toContain('环境自检通过');
  const result = wizard(['1'], [], 'previous');
  for (const step of ['57dccc4', 'cd "$HOME/prism-v0.9.1"', 'sh prism.sh status', 'sh prism.sh doctor', 'sh prism.sh up']) {
    expect(result.stdout).toContain(step);
  }
  expect(result.calls).not.toMatch(/volume |image |load | up -d|owner\.js setup/);
  expect(readdirSync(home)).toEqual([basename(cwd)]);
  mkdirSync(join(cwd, '.restore-pending'));
  const pending = wizard(['1'], [], 'previous');
  expect(pending.stdout).toContain('原快照');
  expect(pending.stdout).toContain('sh prism.sh up --restore');
  expect(pending.stdout).not.toContain('sh prism.sh status');
  expect(pending.stdout).not.toContain('sh prism.sh up 启动');
  expect(pending.calls).not.toMatch(/volume |image |load | up -d/);
  rmSync(join(cwd, 'compose.yaml'));
  const unconfigured = wizard(['1'], [], 'previous');
  expect(unconfigured.stdout).toContain('可能覆盖待提交配置');
  expect(unconfigured.stdout).not.toContain('已归档');
  expect(unconfigured.stdout).toContain('sh prism.sh up --restore');
  expect(unconfigured.stdout).toContain('完整部署参数');
  expect(unconfigured.stdout).toContain('--bind 127.0.0.1');
  expect(unconfigured.stdout).toContain('--upstream');
  expect(unconfigured.stdout).toContain('.compose.pending');
  expect(unconfigured.stdout).toContain('不要传入 --interactive、--non-interactive');
  expect(unconfigured.stdout).not.toContain('sh prism.sh status');
  const unattended = run(['install', '--non-interactive'], 'previous');
  expect(unattended.stderr).toContain('57dccc4');
  expect(unattended.calls).not.toMatch(/volume |image |load | up -d/);
});

test.each(['494c004', 'cd8768b', '4615e11', 'bec1a73', '5301148', '62fa070', '52e34ad'] as const)(
  'after archive-pending the new installer points to the matching wizard or the original manager (%s)',
  { timeout: 20_000 }, build => {
    const { state, kit } = fixture('anonymous', build);
    const { cwd, wizard, run, compose } = kit();
    const restore = ['up', '--restore', savedSnapshot(state)];
    run([...restore, '--port', '19888'], 'before-data');
    const marker = join(cwd, '.restore-pending');
    const binding = readdirSync(marker);
    const before = wizard(['1'], [], 'previous');
    expect(before.stdout).toContain('.compose.pending');
    expect(before.stdout).toContain('待提交配置仍在');
    expect(before.stdout).not.toMatch(/可能覆盖待提交配置|已归档/);
    run(['archive-pending']);
    const result = wizard(['1'], [], 'previous');
    expect(result.stdout).toContain('与构建 ' + build + ' 配套');
    expect(result.stdout).toContain('已归档');
    expect(result.stdout).toContain('新的完整部署参数');
    expect(result.stdout).toContain('sh prism.sh up --restore');
    expect(result.calls).not.toMatch(/volume |image |load | up -d| restore \/snapshot /);
    expect(readdirSync(marker)).toEqual(binding);
    expect(existsSync(join(cwd, 'compose.yaml'))).toBe(false);
    run([...restore, '--port', '19889']);
    expect(compose().services.prism.ports).toEqual(['127.0.0.1:19889:8787']);
    expect(existsSync(marker)).toBe(false);
  });

function restoreExamples(guide: string) {
  return [...guide.replaceAll('\r\n', '\n').matchAll(/^```sh\n([\s\S]*?)\n```$/gm)]
    .map(match => match[1]!).filter(code => code.includes('sh prism.sh up --restore'));
}

test('LF and CRLF copies of the deployment guide yield the same restore commands', () => {
  const guide = readFileSync('docs/DEPLOY-VERIFY.md', 'utf8').replaceAll('\r\n', '\n');
  const commands = restoreExamples(guide);
  expect(commands.length).toBeGreaterThan(0);
  expect(restoreExamples(guide.replaceAll('\n', '\r\n'))).toEqual(commands);
});

test.each(['/bin/sh', '/bin/zsh'].filter(existsSync))(
  'pasted restore examples preserve a quoted snapshot path through %s', { timeout: 30_000 }, shell => {
    const examples = restoreExamples(readFileSync('docs/DEPLOY-VERIFY.md', 'utf8'));
    for (const configured of [true, false]) {
      const { state, kit } = fixture('anonymous', '4615e11');
      const { home, cwd, env, wizard, run, compose } = kit();
      const path = savedSnapshot(state, 'input "quoted": copy');
      run(['up', '--restore', path, '--port', '19888'], configured ? 'restore' : 'before-data');
      if (!configured) run(['archive-pending']);
      const output = wizard(['1'], [], 'previous').stdout.replaceAll('\r', '');
      const command = output.match(/^\(\n[\s\S]*?^\)$/m)?.[0]?.replace('完整部署参数', '--port 19788');
      expect(command).toBeDefined();
      expect(examples).toContain(command);

      // Let the same shell parse the copied block and read the path from stdin.
      // The real manager passes it to the Docker fixture's CSV mount parser.
      const paste = (input: string) => spawnSync(shell, ['-c', command!], {
        cwd: home, env, input, encoding: 'utf8', timeout: 10000,
      });
      writeFileSync(join(state, 'calls'), '');
      expect(paste('\n').status).toBe(1);
      expect(readFileSync(join(state, 'calls'), 'utf8')).toBe('');
      const result = paste(path + '\n');
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(join(state, 'source'), 'utf8').trimEnd()).toBe(path);
      expect(readFileSync(join(state, 'calls'), 'utf8')).toContain(' restore /snapshot ');
      expect(existsSync(join(cwd, '.restore-pending'))).toBe(false);
      expect(compose()['x-prism'].publicPort).toBe(configured ? '19888' : '19788');
    }
  });

test('foreign architectures, unknown manifests and damaged previous builds never suggest executing the kit', () => {
  const { cwd, wizard } = fixture('setup', '57dccc4').kit();
  writeFileSync(join(cwd, 'compose.yaml'), 'saved');
  const foreign = wizard(['1'], [], 'wrong-arch');
  expect(foreign.stdout).toContain('架构不匹配');
  writeFileSync(join(cwd, 'prism.sh'), 'damaged');
  const damaged = wizard(['1'], [], 'damaged');
  expect(damaged.stdout).toContain('文件校验失败');
  writeFileSync(join(cwd, 'CONTENTS.sha256'), 'unknown');
  const unknown = wizard(['1'], [], 'unknown');
  expect(unknown.stdout).toContain('文件清单');
  for (const attempt of [foreign, damaged, unknown]) {
    expect(attempt.stdout).not.toContain('sh prism.sh');
    expect(attempt.calls).not.toMatch(/volume |image |load | up -d/);
  }
});

test('preflight explains when stat cannot report the metadata used by the first menu', () => {
  const { kit, tool } = fixture();
  const { home, cwd, wizard, run } = kit();
  tool('stat', 'case "$2" in %h) echo 1 ;; %a) echo 600 ;; %d:%i) echo 1:2 ;; *) echo "1:2:3:?:?" ;; esac');
  for (const output of [wizard(['5'], [], 'stat').stdout, run(['install', '--check'], 'stat').stderr]) {
    expect(output).toMatch(/stat -c.*GNU coreutils/);
  }
  expect(readdirSync(home)).toEqual([basename(cwd)]);
});

test('scripted installs only need basic stat fields even when menu probes would fail', { timeout: 15_000 }, () => {
  const { kit, tool } = fixture();
  const { run, wizard, compose } = kit();
  tool('stat', 'case "$2" in %h) echo 1 ;; %a) echo 600 ;; *) exit 1 ;; esac');
  tool('date', 'exit 1');
  expect(run(['install', '--non-interactive', '--port', '19888']).calls).toContain(' up -d');
  expect(wizard([], ['--port', '19888']).calls).toContain(' up -d');
  expect(compose()['x-prism'].publicPort).toBe('19888');
  const menu = wizard(['5'], [], 'stat');
  expect(menu.stdout).toContain('重新检查');
  expect(menu.stdout).toContain('stat -c');
});

test('a concurrent deployment between confirmation and lock acquisition blocks startup', () => {
  const { kit, tool } = fixture('setup');
  const { wizard, cwd } = kit();
  tool('flock', 'if [ "$*" = "-n 9" ]; then mkdir "$KIT/.restore-pending"; fi');
  const result = wizard(['1', '', '', 'y'], [], 'concurrent');
  expect(result.stdout).toContain('配置或恢复状态已变化');
  expect(result.calls).not.toMatch(/volume create| up -d|owner\.js setup/);
  expect(existsSync(join(cwd, 'compose.yaml'))).toBe(false);
  expect(existsSync(join(cwd, '.restore-pending'))).toBe(true);
});

test.each([
  ['daemon', '无法连接本机 Docker'], ['remote', 'Docker Unix socket'], ['tcp', 'Docker Unix socket'],
  ['architecture', 'linux/amd64'], ['windows', 'linux/arm64'], ['no-compose', 'Compose 插件'],
  ['no-wait', '--wait-timeout'], ['home', 'HOME'],
])('preflight and real installs reject unsupported environments before taking locks (%s)', (fault, message) => {
  const { state, kit } = fixture();
  const { home, cwd, run } = kit();
  const initial = readdirSync(cwd);
  const attempts = [['install', '--check'], ['install', '--non-interactive']];
  if (fault !== 'home') attempts.push(['up', '--restore', '/nonexistent']);
  for (const args of attempts) {
    const result = run(args, fault);
    expect(result.stderr).toContain(message);
    expect(result.calls).not.toMatch(/volume |image |load | up -d/);
  }
  expect(readdirSync(home)).toEqual([basename(cwd)]);
  expect(readdirSync(cwd)).toEqual(initial);
  expect(existsSync(join(state, 'probes'))).toBe(false);
});

test.each(['tar', 'sha256sum', 'stat', 'realpath', 'mv', 'find', 'od', 'curl'])(
  'preflight rejects incomplete NAS utilities with a specific remedy for %s', name => {
    const { state, kit, tool } = fixture();
    const { home, cwd, run } = kit();
    tool(name, 'exit 1');
    const args = [['template', '--check'], ['install', '--non-interactive']];
    if (['sha256sum', 'stat', 'realpath'].includes(name)) args.push(['up', '--restore', '/nonexistent']);
    for (const request of args) {
      const blocked = run(request, 'limited-tools');
      expect(blocked.stderr).toContain(name);
      expect(blocked.calls).not.toMatch(/volume |image |load | up -d/);
    }
    expect(readdirSync(home)).toEqual([basename(cwd)]);
    expect(existsSync(join(cwd, '.restore-pending'))).toBe(false);
    expect(existsSync(join(state, 'probes'))).toBe(false);
  });

test('rerunning explicit options accepts just the previous installer key without rewriting the saved file',
  { timeout: 15_000 }, () => {
    const { cwd, run } = fixture().kit();
    const args = ['up', '--https', 'prism.test', '--mcp'];
    run(args);
    const config = join(cwd, 'compose.yaml');
    const current = readFileSync(config, 'utf8');
    expect(current).toContain('"PRISM_DOCKER_INSTALLER": "1"');
    const previous = current.replace('PRISM_DOCKER_INSTALLER', 'PRISM_UBUNTU_INSTALLER');
    writeFileSync(config, previous);
    expect(run(args).calls).toContain(' up -d');
    expect(readFileSync(config, 'utf8')).toBe(previous);
    for (const invalid of [
      previous.replace('"PRISM_UBUNTU_INSTALLER": "1"', '"PRISM_UBUNTU_INSTALLER": "0"'),
      previous.replace('PRISM_UBUNTU_INSTALLER', 'OTHER_UBUNTU_INSTALLER'),
      previous.replace('"PRISM_GATEWAY_MCP": "1"', '"PRISM_GATEWAY_MCP": "0"'),
      previous.trimEnd(),
    ]) {
      writeFileSync(config, invalid);
      const rejected = run(args, 'changed');
      expect(rejected.stderr).toContain('已有配置不同');
      expect(rejected.calls).not.toMatch(/volume create| up -d/);
      expect(readFileSync(config, 'utf8')).toBe(invalid);
    }
  });

function expectAgentSteps(output: string) {
  expect(output.match(/复制接入指令/g)).toHaveLength(1);
  expect(output).toMatch(/新建并保存.*已有文档.*授权 Agent/);
  expect(output).toMatch(/只读.*新增文档.*修订文档.*复制接入指令/);
  expect(output).toMatch(/浏览器.*回调地址.*文档.*允许访问/);
  expect(output).toContain('读取和新增');
  expect(output).toMatch(/API Key（兼容方式）.*Bearer Token/);
  expect(output).toContain('不要把设置码、密码或密钥发到聊天里');
}

test('piped installer reads terminal replies and only reissues a setup code with consent', { timeout: 25_000 }, () => {
  const { wizard, compose } = fixture('setup').kit();
  const first = wizard(['', '', '', 'y']);
  expect(first.stdout).toContain('部署方式');
  expect(first.stdout).toContain('首次设置码');
  expect(first.stdout).toContain('创建账户并登录');
  expect(first.stdout).toContain('MCP 已关闭 · 查看接入方式');
  expect(first.stdout).not.toContain('复制接入指令');
  expect(first.stdout.match(/synthetic-code/g)).toHaveLength(1);
  expect(first.calls.match(/owner\.js setup/g)).toHaveLength(1);
  const saved = compose();
  expect(saved['x-prism']).toMatchObject({ mode: 'local', publicPort: '18788', mcp: 'false' });
  const reuse = wizard(['', 'y', '']);
  expect(reuse.stdout).toContain('重新生成');
  expect(reuse.calls).not.toContain('owner.js setup');
  expect(wizard(['1', 'y', 'y']).stdout.match(/synthetic-code/g)).toHaveLength(1);
  expect(compose()).toEqual(saved);
});

test('the wizard rejects changes while waiting for deployment or setup consent', { timeout: 25_000 }, () => {
  const { cwd, run, wizard } = fixture('setup').kit();
  run(['up']);
  const original = readFileSync(join(cwd, 'compose.yaml'), 'utf8');
  for (const scenario of ['changed-restore', 'changed-config', 'changed-setup']) {
    const setup = scenario === 'changed-setup';
    writeFileSync(join(cwd, 'replacement'), original.replaceAll('18788', setup ? '18790' : '18789'));
    const result = wizard(setup ? ['1', 'y', 'y'] : ['1', 'y'], [], scenario);
    expect(result.stdout).toContain('配置或恢复状态已变化');
    expect(result.calls.includes(' up -d')).toBe(setup);
    expect(result.calls).not.toContain('owner.js setup');
    if (scenario === 'changed-restore') rmSync(join(cwd, '.restore-pending'), { recursive: true });
  }
});

test('only a successful live owner response can trigger setup', { timeout: 20_000 }, () => {
  const { wizard, run } = fixture('setup').kit();
  run(['up']);
  for (const fault of ['redirect', 'nested', 'temporary']) {
    const refused = wizard(['1', 'y', 'y'], [], fault);
    expect(refused.calls).toContain(' up -d');
    expect(refused.calls).not.toContain('owner.js setup');
    expect(refused.stdout).not.toContain('synthetic-code');
  }
});

test('bare sh and --interactive both require a private terminal before deployment', { timeout: 15_000 }, () => {
  const { run } = fixture().kit();
  for (const args of [['install'], ['install', '--interactive']]) {
    const missing = run(args, 'no-tty');
    expect(missing.stderr).toContain('私有终端');
    expect(missing.stderr).toContain('--non-interactive');
    expect(missing.calls).toBe('');
    expect(run(args, 'no-tty', 'detached').calls).toBe('');
    for (const stream of ['stdout', 'stderr']) {
      const redirected = run(args, stream, []);
      expect(redirected.stderr + redirected.stdout).toContain('私有终端');
      expect(redirected.calls).toBe('');
    }
  }
  expect(run(['install', '--interactive', '--port', '19800'], 'mixed').calls).toBe('');
  expect(run(['install', '--non-interactive', '--interactive'], 'mixed').calls).toBe('');
  expect(run(['install', ''], 'empty').calls).toBe('');
  expect(run(['install', '--help']).calls).toBe('');
});

test('installer respects non-interactive mode and explicit options in a terminal', { timeout: 20_000 }, () => {
  const { wizard, compose } = fixture('setup').kit();
  const quiet = wizard([], ['--non-interactive', '--port', '19346']);
  expect(quiet.stdout).not.toMatch(/部署方式|查看接入方式/);
  expect(quiet.calls).toContain(' up -d');
  expect(quiet.calls).not.toContain('owner.js setup');
  expect(compose()['x-prism'].publicPort).toBe('19346');
  const detached = fixture('setup').kit().run(['install', '--port', '19345'], '', 'detached');
  expect(detached.calls).toContain(' up -d');
  expect(detached.calls).not.toContain('owner.js setup');
  expect(detached.stdout).not.toContain('查看接入方式');
  const explicit = fixture().kit();
  const proxy = explicit.wizard([], ['--proxy', 'prism.test', '--port', '19344', '--upstream', '19789', '--mcp']);
  expect(proxy.stdout).not.toContain('部署方式');
  expect(proxy.stdout).toContain('检查通过后，用浏览器打开 https://prism.test:19344');
  expect(proxy.stdout).toMatch(/sh prism\.sh doctor.*复制接入指令/s);
  expect(proxy.calls).not.toContain('owner.js setup');
  expectAgentSteps(proxy.stdout);
  expect(explicit.compose()['x-prism']).toMatchObject({ mode: 'proxy', publicPort: '19344', mcp: 'true' });
  expect(explicit.compose().services.prism.environment.PRISM_SERVER_PORT).toBe('19789');
});

test('HTTPS parameters show the same handoff once in a terminal and omit it for automation',
  { timeout: 15_000 }, () => {
    const { wizard } = fixture('setup').kit();
    const result = wizard([], ['--https', 'prism.test', '--mcp']);
    expect(result.stdout).toContain('创建账户并登录');
    expect(result.stdout.match(/synthetic-code/g)).toHaveLength(1);
    expectAgentSteps(result.stdout);
    const unattended = wizard([], ['--non-interactive']);
    expect(unattended.calls).not.toContain('owner.js setup');
    expect(unattended.stdout).not.toMatch(/复制接入指令|查看接入方式/);
  });

test('saved HTTPS settings require confirmation or explicit automation on rerun', { timeout: 20_000 }, () => {
  const { state, kit } = fixture();
  const { run, wizard, compose } = kit();
  // Both mode switches are also legal OAuth client IDs in the packaged CLI.
  const clients = [
    { clientId: '--interactive', redirectUri: 'https://writer.test/callback' },
    { clientId: '--non-interactive', redirectUri: 'https://reader.test/callback' },
  ];
  const restore = run(['install', '--restore', savedSnapshot(state), '--https', 'prism.test', '--mcp',
    ...clients.flatMap(({ clientId, redirectUri }) => ['--oauth-client', clientId, redirectUri])]);
  expect(restore.calls).toContain(' restore /snapshot ');
  expect(restore.stdout).not.toMatch(/部署方式|复制接入指令/);
  const saved = compose();
  expect(saved['x-prism']).toMatchObject({ mode: 'https', origin: 'https://prism.test', mcp: 'true', oauth: 'true' });
  expect(JSON.parse(saved.services.prism.environment.PRISM_OAUTH_CLIENTS)).toEqual(clients);
  expect(run(['install'], 'no-tty').calls).toBe('');
  const declined = wizard(['', '']);
  expect(declined.stdout).toContain('https://prism.test/mcp');
  expect(declined.calls).not.toContain(' up -d');
  const resumed = run(['install', '--non-interactive']);
  expect(resumed.calls).toContain(' up -d');
  expect(resumed.calls).not.toMatch(/ restore \/snapshot |volume create|owner\.js setup/);
  expect(compose()).toEqual(saved);
});

test('cancelling is inert and refilling the wizard discards previous remote options', { timeout: 15_000 }, () => {
  const { state, kit } = fixture();
  const { wizard, compose, volume } = kit();
  const cancel = wizard(['1', '', '', '']);
  expect(cancel.stdout).toContain('开始安装');
  expect(cancel.calls).not.toMatch(/volume create| up -d/);
  expect(existsSync(volume)).toBe(false);
  writeFileSync(join(state, 'busy'), '18788');
  const retry = wizard(['2', 'old.test', '2', '', 'r', '1', '', '', 'y', '1', '19443', '', 'y']);
  expect(retry.stdout).toContain('18788 已被占用');
  expect(compose()['x-prism']).toMatchObject({ mode: 'local', publicPort: '19443', mcp: 'false' });
  expect(JSON.stringify(compose())).not.toContain('old.test');
});

test('changing a busy port retains a pending snapshot choice and never starts an empty library',
  { timeout: 15_000 }, () => {
    const { state, kit } = fixture();
    const { wizard, compose } = kit();
    const source = savedSnapshot(state);
    writeFileSync(join(state, 'busy'), '18788');
    const result = wizard(['1', '6000', '18788', 'y', source, 'y', '1', '18782', 'y']);
    expect(result.stdout).toContain('浏览器会阻止访问端口 6000');
    expect(result.stdout).toContain('18788 已被占用');
    expect(result.stdout.match(/从 Schema 16 备份恢复/g)).toHaveLength(1);
    expect(result.stdout.match(/已保留上次选择的恢复快照/g)).toHaveLength(1);
    expect(result.stdout).not.toContain('创建独立新库');
    expect(result.calls).toContain(' restore /snapshot ');
    expect(result.calls.indexOf(' restore /snapshot ')).toBeLessThan(result.calls.indexOf(' up -d'));
    expect(compose().services.prism.environment.PRISM_CONTAINER_WEB_PORT).toBe('18782');
  });

test('browser port checks apply to the public listener only', { timeout: 15_000 }, () => {
  const { wizard, compose } = fixture().kit();
  const result = wizard(['4', 'prism.test', '10080', '18789', '6000', '1', '1', 'n', 'y', 'n']);
  expect(result.stdout).toContain('浏览器会阻止访问端口 10080');
  expect(result.stdout).toContain('上游端口 [18790]');
  expect(compose().services.prism.environment.PRISM_SERVER_PORT).toBe('6000');
});

test('interactive automatic HTTPS passes separate OAuth client registrations', { timeout: 15_000 }, () => {
  const { wizard, compose } = fixture().kit();
  const clients = [
    { clientId: 'writer', redirectUri: 'https://writer.test/cb' },
    { clientId: 'reader', redirectUri: 'https://reader.test/path:443/cb' },
  ];
  const input = clients.flatMap(({ clientId, redirectUri }, i) => [clientId, redirectUri, i ? '' : 'y']);
  const result = wizard(['2', 'prism.test', '3', ...input, '', 'y'], ['--interactive']);
  expect(result.stdout).toContain('请输入域名');
  expect(result.stdout).toContain('已有所有者，请使用原账号登录');
  expectAgentSteps(result.stdout);
  expect(compose()['x-prism']).toMatchObject({ mode: 'https', origin: 'https://prism.test', mcp: 'true', oauth: 'true' });
  expect(JSON.parse(compose().services.prism.environment.PRISM_OAUTH_CLIENTS)).toEqual(clients);
});

test('remote MCP discovers browser authorization without preregistration and keeps API key compatibility',
  { timeout: 15_000 }, () => {
    const { state, kit } = fixture('setup');
    const { wizard, compose, run } = kit();
    const result = wizard(['2', 'prism.test', '2', '', 'y']);
    expectAgentSteps(result.stdout);
    expect(result.stdout).toContain('浏览器授权');
    expect(result.stdout).toContain('API Key');
    expect(result.stdout).not.toContain('OAuth 客户端 ID');
    expect(result.calls).not.toContain('--oauth-client');
    expect(result.calls).toContain('owner.js setup');
    const saved = compose();
    expect(saved.services.prism.environment.PRISM_GATEWAY_MCP).toBe('1');
    expect(saved.services.prism.environment).not.toHaveProperty('PRISM_OAUTH_CLIENTS');
    const probes = readFileSync(join(state, 'probes'), 'utf8');
    expect(probes).toContain('https://prism.test/.well-known/oauth-protected-resource/mcp');
    expect(probes).toContain('https://prism.test/.well-known/oauth-authorization-server');
    expect(probes).not.toContain('/register');
    expect(run(['doctor']).stdout).toContain('已公布自动注册入口');
    expect(wizard(['1', 'y', 'n']).stdout).toContain('自动注册');
    expect(compose()).toEqual(saved);
  });

test('the wizard does not issue a setup code if a proxy breaks automatic discovery', { timeout: 20_000 }, () => {
  const { state, kit } = fixture('setup');
  const { wizard, run } = kit();
  const result = wizard(['2', 'prism.test', '2', '', 'y'], [], 'no-registration');
  expect(result.stdout).toContain('自动注册入口不匹配');
  expect(result.stdout).not.toContain('复制接入指令');
  expect(result.calls).not.toContain('owner.js setup');
  for (const fault of ['no-challenge', 'other-issuer', 'bad-registration', 'redirected-discovery']) {
    expect(run(['doctor'], fault).stderr).toContain('OAuth');
  }
  expect(readFileSync(join(state, 'probes'), 'utf8')).not.toContain('https://other.test');
});

test('the default HTTPS wizard keeps remote MCP and automatic registration off', { timeout: 15_000 }, () => {
  const { state, kit } = fixture();
  const { wizard, compose } = kit();
  const result = wizard(['2', 'prism.test', '', '', 'y']);
  expect(compose().services.prism.environment.PRISM_GATEWAY_MCP).toBe('0');
  expect(result.stdout).toContain('MCP 已关闭 · 查看接入方式');
  expect(result.stdout).not.toContain('复制接入指令');
  expect(readFileSync(join(state, 'probes'), 'utf8')).not.toContain('/.well-known/');
});

test('OAuth registration retries reserved IDs and conflicting or invalid callbacks in place', { timeout: 15_000 }, () => {
  const { wizard, compose } = fixture().kit();
  const result = wizard(['2', 'prism.test', '3', 'constructor', 'reader',
    'https://prism.test/api/callback', 'http://127.0.0.1:8211/auth/callback',
    'https://reader.test:443/callback', 'https://reader.test:65536/callback',
    'https://reader.test/回调', 'https://reader.test/a/../cb', 'https://reader.test/a\\cb',
    'http://127.0.0.1:8211/callback', '', '', 'y']);
  expect(result.stdout).toContain('保留名称');
  expect(result.stdout.match(/路由冲突/g)).toHaveLength(2);
  expect(result.stdout).toContain('默认端口 443');
  expect(result.stdout).toContain('65535');
  expect(result.stdout.match(/规范回调地址/g)).toHaveLength(3);
  expect(JSON.parse(compose().services.prism.environment.PRISM_OAUTH_CLIENTS)).toEqual([
    { clientId: 'reader', redirectUri: 'http://127.0.0.1:8211/callback' },
  ]);
});

function savedSnapshot(state: string, name = 'saved snapshot', content = 'synthetic') {
  const snapshot = join(state, name);
  mkdirSync(join(snapshot, 'attachments'), { recursive: true });
  writeFileSync(join(snapshot, 'snapshot.sqlite'), content);
  writeFileSync(join(snapshot, 'sha256'), createHash('sha256').update(content).digest('hex') + '\n');
  writeFileSync(join(snapshot, 'attachments/example'), 'synthetic');
  return snapshot;
}

function invalidSnapshots(state: string, snapshot: string) {
  const alias = join(state, 'latest');
  symlinkSync(snapshot, alias);
  const parent = join(state, 'alias');
  symlinkSync(state, parent);
  const linked = join(state, 'linked');
  mkdirSync(linked);
  symlinkSync(join(snapshot, 'snapshot.sqlite'), join(linked, 'snapshot.sqlite'));
  copyFileSync(join(snapshot, 'sha256'), join(linked, 'sha256'));
  const malformed = join(state, 'malformed');
  mkdirSync(malformed);
  for (const name of ['snapshot.sqlite', 'sha256', 'attachments']) writeFileSync(join(malformed, name), 'synthetic');
  const empty = join(state, 'empty');
  mkdirSync(empty);
  copyFileSync(join(snapshot, 'snapshot.sqlite'), join(empty, 'snapshot.sqlite'));
  writeFileSync(join(empty, 'sha256'), '');
  return [alias + '/', alias + '/.', join(parent, basename(snapshot)), snapshot + '/attachments/../', linked, malformed, empty];
}

test('direct restore retains its intent after invalid paths and accepts a real directory with trailing slashes',
  { timeout: 15_000 }, () => {
    const { state, kit } = fixture();
    const { cwd, run, volume } = kit();
    const snapshot = savedSnapshot(state, 'input "quoted": copy');
    const original = () => ['snapshot.sqlite', 'sha256', 'attachments/example'].map(name => readFileSync(join(snapshot, name)));
    const before = original();
    for (const invalid of invalidSnapshots(state, snapshot)) {
      const blocked = run(['up', '--restore', invalid], 'invalid');
      expect(blocked.calls).not.toMatch(/volume create|target=\/input| up -d/);
      expect(existsSync(volume)).toBe(false);
      expect(existsSync(join(cwd, '.restore-pending'))).toBe(true);
    }
    expect(run(['up'], 'pending').stderr).toContain('上次恢复未完成');
    const result = run(['up', '--restore', snapshot + '///']);
    expect(result.calls).toContain('"source=' + snapshot.replaceAll('"', '""') + '",target=/input,readonly');
    expect(result.calls).toContain(' restore /snapshot ');
    expect(existsSync(join(cwd, '.restore-pending'))).toBe(false);
    expect(original()).toEqual(before);
  });

test('interactive certificate and restore paths reach the packaged script before startup', { timeout: 15_000 }, () => {
  const { state, kit } = fixture();
  const { wizard, compose } = kit();
  const snapshot = savedSnapshot(state, 'Prism lab, backup');
  for (const name of ['privkey.pem', 'fullchain.pem']) writeFileSync(join(state, name), 'synthetic', { mode: 0o600 });
  const invalid = invalidSnapshots(state, snapshot);
  const result = wizard(['3', 'prism.test', state + '/', '18443', 'y', '2', 'y', ...invalid, snapshot + '/', 'y']);
  expect(result.stdout.match(/请检查快照目录和文件类型/g)).toHaveLength(invalid.length);
  expect(result.stdout).toContain('恢复后的库已停用原有连接');
  expectAgentSteps(result.stdout);
  expect(result.calls).toContain('"source=' + snapshot + '",target=/input,readonly');
  expect(result.calls).toContain(' restore /snapshot ');
  expect(compose().services.prism.ports).toEqual(['127.0.0.1:18443:443']);
  expect(compose()['x-prism']).toMatchObject({ certs: state, mcp: 'true', oauth: 'false' });
  expect(result.calls).not.toContain('owner.js setup');
});

test.each(['bind', 'upstream'])('a retry before volume creation must preserve --%s', { timeout: 20_000 }, option => {
  const { state, kit } = fixture();
  const { cwd, run, volume } = kit();
  const source = savedSnapshot(state);
  for (const name of ['privkey.pem', 'fullchain.pem']) writeFileSync(join(state, name), 'synthetic', { mode: 0o600 });
  const entry = option === 'bind'
    ? ['--https', 'prism.test', '--cert-dir', state, '--port', '18443']
    : ['--proxy', 'prism.test'];
  const base = ['up', '--restore', source, ...entry, '--mcp'];
  const complete = [...base, '--' + option, option === 'bind' ? '127.0.0.1' : '19888'];
  run(complete, 'before-data');
  const file = join(cwd, '.compose.pending');
  const original = readFileSync(file, 'utf8');
  const marker = join(cwd, '.restore-pending');
  const binding = readdirSync(marker);
  expect(existsSync(volume)).toBe(false);
  for (const args of [base, ['up', '--restore', source]]) {
    const blocked = run(args, 'missing-setting');
    expect(blocked.stderr).toContain('待提交配置');
    expect(blocked.calls).not.toMatch(/PRISM_PROVISION=1|volume create --label| restore \/snapshot | up -d/);
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(readdirSync(marker)).toEqual(binding);
    expect(existsSync(volume)).toBe(false);
    expect(existsSync(join(cwd, 'compose.yaml'))).toBe(false);
  }
  const retry = run(complete);
  expect(retry.calls).toContain(' restore /snapshot ');
  expect(readFileSync(join(cwd, 'compose.yaml'), 'utf8')).toBe(original);
  expect(existsSync(file)).toBe(false);
  expect(existsSync(marker)).toBe(false);
});

test('explicitly archiving a pending configuration allows a new port without losing the snapshot binding',
  { timeout: 20_000 }, () => {
    const { state, kit } = fixture();
    const { cwd, run, compose } = kit();
    const restore = ['up', '--restore', savedSnapshot(state)];
    run([...restore, '--port', '19888'], 'before-data');
    const pending = join(cwd, '.compose.pending');
    const saved = readFileSync(pending, 'utf8');
    const binding = readdirSync(join(cwd, '.restore-pending'));
    expect(run([...restore, '--port', '19889'], 'conflict').stderr).toContain('archive-pending');
    expect(run(['archive-pending'], 'unavailable').stderr).toContain('无法核对 Docker 数据卷');
    expect(readFileSync(pending, 'utf8')).toBe(saved);
    const archived = run(['archive-pending']);
    expect(archived.calls).not.toMatch(/volume create|volume rm| up -d/);
    expect(existsSync(pending)).toBe(false);
    const dir = readdirSync(cwd).find(name => name.startsWith('.pending-saved.'));
    expect(readFileSync(join(cwd, dir!, 'compose.yaml'), 'utf8')).toBe(saved);
    expect(readdirSync(join(cwd, '.restore-pending'))).toEqual(binding);
    run(['up', '--restore', savedSnapshot(state, 'other', 'different')], 'wrong');
    run([...restore, '--port', '19889']);
    expect(compose().services.prism.ports).toEqual(['127.0.0.1:19889:8787']);
    expect(run(['archive-pending'], 'blocked').stderr).toContain('已有卷或配置');
  });

test.each([2, 127])('a volume name lookup error (%i) preserves the pending deployment', { timeout: 20_000 }, code => {
  const { state, kit, tool } = fixture();
  const { cwd, volume, run, wizard } = kit();
  const source = savedSnapshot(state);
  run(['up', '--restore', source, '--port', '19888'], 'lost-reply');
  const pending = join(cwd, '.compose.pending');
  const saved = readFileSync(pending, 'utf8');
  const marker = join(cwd, '.restore-pending');
  const binding = readdirSync(marker);
  expect(existsSync(volume)).toBe(true);
  tool('grep', `if [ "$FAIL" = lookup ] && [ "$1" = -Fxq ] && [ "$2" = "${basename(volume)}" ]; then
      cat > "$STATE/listing"
      exit ${code}
    fi
    PATH=/usr/bin:/bin exec grep "$@"`);
  for (const command of ['archive-pending', 'cancel-restore', 'up', 'wizard']) {
    const result = command === 'wizard' ? wizard(['1'], [], 'lookup') : run([command], 'lookup');
    const output = result.stdout + result.stderr;
    expect(output).toContain('无法核对 Docker 数据卷');
    expect(output).not.toMatch(/数据卷尚未创建|原配置已保存在|已取消首次恢复/);
    expect(readFileSync(join(state, 'listing'), 'utf8').split('\n')).toContain(basename(volume));
    expect(result.calls).not.toMatch(/volume create|volume rm| up -d| restore \/snapshot /);
    expect(readFileSync(pending, 'utf8')).toBe(saved);
    expect(readdirSync(marker)).toEqual(binding);
    expect(existsSync(join(cwd, 'compose.yaml'))).toBe(false);
    expect(readdirSync(cwd).some(name => name.startsWith('.pending-saved.'))).toBe(false);
  }
  expect(run(['up', '--restore', source]).calls).toContain(' up -d');
  expect(readFileSync(join(cwd, 'compose.yaml'), 'utf8')).toBe(saved);
});

test('an unpublished configuration resumes only with the rehearsed snapshot, even at a new path', { timeout: 20_000 }, () => {
  const { state, kit } = fixture();
  const { cwd, wizard, run } = kit();
  const source = savedSnapshot(state);
  run(['up', '--restore', source, '--port', '19888'], 'lost-reply');
  const pending = readFileSync(join(cwd, '.compose.pending'), 'utf8');
  const marker = join(cwd, '.restore-pending');
  expect(run(['archive-pending'], 'blocked').stderr).toContain('已有卷或配置');
  expect(readFileSync(join(cwd, '.compose.pending'), 'utf8')).toBe(pending);
  const binding = 'sha256-' + readFileSync(join(source, 'sha256'), 'utf8').trim();
  expect(readdirSync(marker)).toEqual([binding]);
  const other = savedSnapshot(state, 'wrong', 'a different database');
  const blocked = wizard(['1', other, 'y'], [], 'wrong-snapshot');
  expect(blocked.stdout).toContain('快照与上次演练成功的快照不同');
  expect(blocked.calls).not.toMatch(/ restore \/snapshot | up -d/);
  expect(readdirSync(marker)).toEqual([binding]);
  const result = wizard(['1', savedSnapshot(state, 'copy'), 'y']);
  expect(result.stdout).toContain('http://127.0.0.1:19888');
  expect(result.calls).toContain(' restore /snapshot ');
  expect(readFileSync(join(cwd, 'compose.yaml'), 'utf8')).toBe(pending);
  expect(existsSync(join(cwd, '.restore-pending'))).toBe(false);
  expect(existsSync(join(cwd, '.compose.pending'))).toBe(false);
  expect(readFileSync(join(state, 'restores'), 'utf8')).toBe('restored\n');
});

test.each([
  ['nginx', '1', 'n', ''], ['caddy', '2', 'y', ''], ['nginx', '1', 'y', 'stale'],
])('existing %s proxy must serve the expected route before setup (%#)', { timeout: 15_000 }, (proxy, choice, reload, fault) => {
  const { cwd, wizard, compose } = fixture('setup').kit();
  const result = wizard(['4', 'prism.test', '8443', '19889', choice, '2', '', 'y', reload], [], fault);
  expect(existsSync(join(cwd, 'private', 'prism.' + proxy))).toBe(true);
  expect(compose()['x-prism']).toMatchObject({ mode: 'proxy', origin: 'https://prism.test:8443', mcp: 'true' });
  expect(compose().services.prism.environment.PRISM_SERVER_PORT).toBe('19889');
  expect(result.calls.includes('owner.js setup')).toBe(reload === 'y' && !fault);
  if (reload === 'y' && !fault) expectAgentSteps(result.stdout);
  else expect(result.stdout).not.toContain('复制接入指令');
});

test('two homes sharing one daemon cannot silently reuse volumes', { timeout: 15_000 }, () => {
  const { kit } = fixture();
  const first = kit();
  first.run(['install', '--non-interactive']);
  expect(first.compose()['x-prism']).toMatchObject({ mode: 'local', publicPort: '18788', mcp: 'false' });
  const other = kit();
  const blocked = other.run(['install', '--proxy', 'prism.test'], 'foreign');
  expect(blocked.stderr).toContain('其他安装目录');
  expect(blocked.calls).not.toContain(' up -d');
  first.run(['install', '--non-interactive']);
});

test('both entry points reject a remote Docker context before changing any volumes', () => {
  const { run } = fixture().kit();
  for (const args of [['install', '--non-interactive'], ['up'], ['down']]) {
    const blocked = run(args, 'remote');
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

test('an unavailable daemon cannot be mistaken for an empty installation', { timeout: 15_000 }, () => {
  const { state, kit } = fixture();
  const { run, cwd } = kit();
  const restore = ['up', '--restore', savedSnapshot(state)];
  const marker = join(cwd, '.restore-pending');
  run(['up']);
  writeFileSync(join(state, 'receipt'), 'existing\n');
  const existing = run(restore, 'inspect-once');
  expect(existing.calls).not.toMatch(/volume create| restore \/snapshot | up -d/);
  expect(existsSync(marker)).toBe(false);
  run(['up']);
});

test('an interrupted volume inspection never replaces saved pending options with defaults', { timeout: 15_000 }, () => {
  const { cwd, run, wizard, compose } = fixture().kit();
  run(['up', '--port', '19888'], 'lost-reply');
  const pending = join(cwd, '.compose.pending');
  const saved = readFileSync(pending, 'utf8');
  for (const result of [run(['up'], 'unavailable'), wizard(['1'], [], 'unavailable')]) {
    expect(result.stdout + result.stderr).toContain('无法核对 Docker 数据卷');
    expect(result.calls).not.toMatch(/volume create| up -d/);
    expect(readFileSync(pending, 'utf8')).toBe(saved);
  }
  const interrupted = run(['up'], 'inspect-once');
  expect(interrupted.calls).not.toMatch(/volume create| up -d/);
  expect(readFileSync(pending, 'utf8')).toBe(saved);
  expect(existsSync(join(cwd, 'compose.yaml'))).toBe(false);
  run(['up']);
  expect(compose()['x-prism'].publicPort).toBe('19888');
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

test('cancelling a rehearsed restore before volume creation preserves unknown files and the source', () => {
  const { state, kit } = fixture();
  const { run, cwd } = kit();
  const snapshot = savedSnapshot(state);
  const marker = join(cwd, '.restore-pending');
  run(['up', '--restore', snapshot, '--bad-option'], 'invalid');
  expect(readdirSync(marker)).toHaveLength(1);
  const note = join(marker, 'note');
  writeFileSync(note, 'preserve me');
  expect(run(['cancel-restore'], 'unexpected').stderr).toContain('恢复标记');
  expect(readFileSync(note, 'utf8')).toBe('preserve me');
  rmSync(note);
  run(['cancel-restore']);
  expect(existsSync(marker)).toBe(false);
  expect(readFileSync(join(snapshot, 'snapshot.sqlite'), 'utf8')).toBe('synthetic');
});

test('rehearsal and restore failures block startup, and startup retries preserve restored data', { timeout: 20_000 }, () => {
  const { state, kit } = fixture();
  const { run, cwd } = kit();
  const source = savedSnapshot(state, 'snapshot');
  rmSync(join(source, 'attachments/example'));
  const restore = ['up', '--restore', source, '--proxy', 'prism.test'];
  const failed = run(restore, 'rehearsal');
  expect(failed.calls).toContain('rehearse /snapshot');
  expect(failed.calls).not.toContain('volume create --label');
  expect(readdirSync(join(cwd, '.restore-pending'))).toEqual([]);
  expect(run(['up'], 'pending').calls).not.toContain(' up -d');
  savedSnapshot(state, 'snapshot', 'corrected');
  const interrupted = run(restore, 'restore');
  expect(interrupted.calls).toContain(' restore /snapshot ');
  expect(interrupted.calls).not.toContain(' up -d');
  expect(existsSync(join(cwd, '.restore-pending'))).toBe(true);
  expect(run(['up'], 'pending').stderr).toContain('上次恢复未完成');
  const other = savedSnapshot(state, 'other');
  expect(run(['up', '--restore', other], 'wrong-snapshot').calls).not.toContain(' restore /snapshot ');
  expect(run(restore, 'startup').calls).toContain(' up -d');
  expect(existsSync(join(cwd, '.restore-pending'))).toBe(false);
  expect(run(restore, 'duplicate').stderr).toContain('去掉 --restore');
  run(['up']);
  expect(readFileSync(join(state, 'restores'), 'utf8')).toBe('restored\n');
});

test('a legacy empty marker cannot bind a different snapshot over an existing receipt', { timeout: 15_000 }, () => {
  const { state, kit } = fixture();
  const { run, cwd } = kit();
  const original = savedSnapshot(state);
  run(['up', '--restore', original], 'startup');
  const marker = join(cwd, '.restore-pending');
  mkdirSync(marker);
  copyFileSync(join(original, 'sha256'), join(state, 'receipt'));
  const wrong = run(['up', '--restore', savedSnapshot(state, 'other', 'different')], 'wrong');
  expect(wrong.calls).toContain(':/data:ro');
  expect(wrong.calls).not.toMatch(/ restore \/snapshot | up -d/);
  expect(readdirSync(marker)).toEqual([]);
  expect(run(['up', '--restore', original]).calls).toContain(' up -d');
  expect(existsSync(marker)).toBe(false);
  expect(readFileSync(join(state, 'restores'), 'utf8')).toBe('restored\n');
});

test('backup publishes a verified directory only after the copied snapshot passes rehearsal', { timeout: 15_000 }, () => {
  const { cwd, run } = fixture().kit('Prism lab, A:B "quoted" ');
  run(['up']);
  const verified = () => readdirSync(join(cwd, 'backups')).filter(name => name.startsWith('verified.'));
  const incomplete = run(['backup'], 'incomplete');
  expect(incomplete.calls).toContain('rehearse /snapshot');
  expect(run(['backup'], 'mismatch').stderr).toContain('卷外备份与原快照不符');
  expect(run(['backup'], 'staged-mismatch').stderr).toContain('卷外备份与原快照不符');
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
