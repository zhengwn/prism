import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const script = 'deploy/docker/configure.mjs';
const gateway = '/run/prism-gateway';
const managed = ['--https', 'prism.test'];
const external = ['--proxy', 'prism.test'];
const clients = ['--oauth-client', 'handoff', 'https://client.test/callback'];

// Start with an empty environment, never inherit deployment settings or
// provision a gateway. Exercise the same stdin form as the packaged image.
function run(args: string[], input?: string) {
  return spawnSync(process.execPath, input ? ['--input-type=module', '-', ...args] : [script, ...args], {
    env: {}, input, encoding: 'utf8', timeout: 10000,
  });
}

function render(...args: string[]) {
  const result = run(args);
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  expect(result.stdout).not.toMatch(/x-prism-proxy-token|prism_[a-zA-Z0-9_-]{40,}|private key/i);
  return JSON.parse(result.stdout);
}

test('the release tag, package folder, image and Compose project agree with the service version', () => {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
  const tag = 'v' + version;
  const name = 'prism-' + tag.replaceAll('.', '-');
  const installer = readFileSync('deploy/docker/install.sh', 'utf8');
  const manager = readFileSync('deploy/docker/prism.sh', 'utf8');
  expect(installer).toContain('tag=' + tag + '\n');
  expect(installer).toContain('folder=prism-$tag');
  for (const file of [installer, manager]) expect(file).toContain('project=' + name + '\n');
  expect(manager).toContain('prism-local:' + tag + '-$arch');
  const { services, name: project } = render();
  expect(project).toBe(name);
  expect(services.prism.image).toBe('prism-local:' + tag + '-' + services.prism.platform.split('/')[1]);
});

test('standalone stacks use the release images and keep the Web stack independent from the gateway', () => {
  const local = readFileSync('deploy/docker/compose.yaml', 'utf8');
  const https = readFileSync('deploy/docker/compose.https.yaml', 'utf8');
  const { services } = render(...managed);
  const image = services.prism.image.replace(/-(amd64|arm64)$/, '-${PRISM_ARCH:-amd64}');
  for (const stack of [local, https]) {
    expect(stack).toContain('name: prism-docker\n');
    expect(stack).toContain('image: ' + image + '\n');
    expect(stack).toContain('pull_policy: never');
    expect(stack).toContain('prism-data:/data');
    expect(stack).not.toMatch(/\bbuild:|docker\.sock|PRISM_\w+_INSTALLER|privileged:/);
  }
  expect(local).toContain('host_ip: 127.0.0.1');
  expect(local).toContain('published: "${PRISM_WEB_PORT:-18788}"');
  expect(local).toContain('PRISM_CONTAINER_WEB_PORT: "${PRISM_WEB_PORT:-18788}"');
  expect(local).not.toMatch(/GATEWAY|PRISM_LOCAL_MCP|0\.0\.0\.0/);
  expect(https).toContain('image: ' + services.caddy.image);
  expect(https).toContain('PRISM_GATEWAY_MCP: "${PRISM_GATEWAY_MCP:-0}"');
  expect(https).toContain('PRISM_HTTPS_ORIGIN: "https://${PRISM_DOMAIN:?');
  expect(https).toContain('condition: service_completed_successfully');
  expect(https).toContain('network_mode: service:prism');
  expect(https).not.toContain('target: 8787');
  expect(https.split('  caddy:\n')[1]).not.toContain('prism-data:/data');
});

test('default verification server exposes only loopback Web and no gateway or MCP credentials', () => {
  const result = render();
  expect(Object.keys(result.services)).toEqual(['prism']);
  expect(result.volumes).toEqual({ 'verification-data': { external: true, name: result.name + '_verification-data' } });
  const { prism } = result.services;
  expect(prism).not.toHaveProperty('network_mode');
  expect(prism.ports).toEqual(['127.0.0.1:18788:8787']);
  expect(prism.environment).toEqual({
    PRISM_SERVER_DATA_DIR: '/data/instance', PRISM_CONTAINER_WEB_PORT: '18788', PRISM_DOCKER_INSTALLER: '1',
  });
  expect(prism.volumes).toEqual(['verification-data:/data']);
  expect(prism.pull_policy).toBe('never');
  expect(result['x-prism']).toMatchObject({ mode: 'local', mcp: 'false', oauth: 'false' });
  const custom = render('--port', '29700').services.prism;
  expect(custom.ports).toEqual(['127.0.0.1:29700:8787']);
  expect(custom.environment.PRISM_CONTAINER_WEB_PORT).toBe('29700');
});

test('automatic HTTPS shares only the network namespace and enables MCP independently', () => {
  const { services, volumes } = render(...managed);
  expect(services.prism.ports).toEqual(['0.0.0.0:80:80', '0.0.0.0:443:443']);
  expect(services.prism.environment).toMatchObject({
    PRISM_CONTAINER_GATEWAY: '1', PRISM_DOCKER_INSTALLER: '1', PRISM_GATEWAY_MCP: '0', PRISM_HTTPS_ORIGIN: 'https://prism.test',
    PRISM_PROXY_SECRET_FILE: gateway + '/token', PRISM_SERVER_PORT: '8787',
  });
  expect(services.prism.healthcheck.test).toEqual(['CMD', 'node', 'apps/server/dist/gateway-health.js']);
  expect(services.caddy.network_mode).toBe('service:prism');
  expect(services.caddy.depends_on.prism.condition).toBe('service_healthy');
  expect(services.caddy.volumes).toEqual(['gateway:' + gateway + ':ro', 'caddy-data:/data']);
  expect(services.prism.volumes).toEqual(['verification-data:/data', 'gateway:' + gateway + ':ro']);
  expect(volumes.gateway.external).toBe(true);
  const enabled = render(...managed, '--mcp');
  expect(enabled.services.prism.environment.PRISM_GATEWAY_MCP).toBe('1');
  expect(enabled.services.prism.environment).not.toHaveProperty('PRISM_CONTAINER_WEB_PORT');
  expect(enabled.services.prism.environment).not.toHaveProperty('PRISM_OAUTH_CLIENTS');
});

test('only the two certificate files are mounted on Caddy, with an explicit loopback mapping for tests', () => {
  const args = [...managed, '--cert-dir', '/srv/tls', '--port', '18443'];
  const local = render(...args, '--bind', '127.0.0.1', '--mcp');
  expect(local.services.prism.ports).toEqual(['127.0.0.1:18443:443']);
  expect(local.services.prism.environment.PRISM_HTTPS_ORIGIN).toBe('https://prism.test:18443');
  expect(local.services.prism.volumes).toEqual(['verification-data:/data', 'gateway:' + gateway + ':ro']);
  expect(local.volumes['caddy-data']).toEqual({ external: true, name: local.name + '_caddy-data' });
  expect(local.services.caddy.volumes.slice(2)).toEqual(['fullchain.pem', 'privkey.pem'].map(file => ({
    type: 'bind', source: '/srv/tls/' + file, target: '/certs/' + file,
    read_only: true, bind: { create_host_path: false },
  })));
  expect(render(...args).services.prism.ports).toEqual(['0.0.0.0:18443:443']);
});

test('certificate directory completion produces the same mounts and saved configuration as the wizard', () => {
  const manual = (dir: string) => render(...managed, '--cert-dir', dir, '--bind', '127.0.0.1');
  const expected = manual('/srv/tls');
  expect(manual('/srv/tls/')).toEqual(expected);
  expect(manual('/srv/tls///')).toEqual(expected);
});

test('host proxy defaults match the wizard when HTTPS occupies the usual upstream port', () => {
  const args = [...external, '--port', '18789', '--mcp'];
  expect(render(...args)).toEqual(render(...args, '--upstream', '18790'));
  expect(render(...args, '--upstream', '19789').services.prism.environment.PRISM_SERVER_PORT).toBe('19789');
  expect(render(...external, '--port', '18790').services.prism.environment.PRISM_SERVER_PORT).toBe('18789');
});

test('host proxy keeps public and upstream ports distinct and registers exact OAuth clients', () => {
  const args = [...external, '--port', '8443', '--upstream', '17003', '--mcp', ...clients,
    '--oauth-client', 'other', 'https://second.test/return/$value'];
  const result = render(...args);
  const fromStdin = run(args, readFileSync(script, 'utf8'));
  expect(fromStdin.status).toBe(0);
  expect(JSON.parse(fromStdin.stdout)).toEqual(result);
  expect(Object.keys(result.services)).toEqual(['prism']);
  const { prism } = result.services;
  expect(prism.network_mode).toBe('host');
  expect(prism.environment).not.toHaveProperty('PRISM_CONTAINER_WEB_PORT');
  expect(prism).not.toHaveProperty('ports');
  expect(prism.environment).toMatchObject({
    PRISM_CONTAINER_GATEWAY: '1', PRISM_DOCKER_INSTALLER: '1', PRISM_GATEWAY_MCP: '1', PRISM_HTTPS_ORIGIN: 'https://prism.test:8443',
    PRISM_SERVER_PORT: '17003',
  });
  expect(JSON.parse(prism.environment.PRISM_OAUTH_CLIENTS)).toEqual([
    { clientId: 'handoff', redirectUri: 'https://client.test/callback' },
    { clientId: 'other', redirectUri: 'https://second.test/return/$$value' },
  ]);
  expect(result['x-prism']).toMatchObject({ mode: 'proxy', publicPort: '8443', mcp: 'true', oauth: 'true' });
});

test('only private proxy snippets contain the shared credential, with HTTPS authority and upstream preserved', () => {
  const renderTemplates = `
    import { parseOptions, compose, proxyFiles } from './deploy/docker/configure.mjs';
    const marker = 'synthetic-placeholder';
    const rows = [
      ['--https', 'prism.test'],
      ['--https', 'prism.test', '--cert-dir', '/srv/tls', '--port', '18443'],
      ['--proxy', 'prism.test', '--upstream', '17003', '--port', '8443'],
    ].map(args => {
      const options = parseOptions([...args, '--mcp']);
      options.routeId = '0123456789abcdef'.repeat(2);
      const files = proxyFiles(options, marker);
      if (JSON.stringify(compose(options, 'amd64')).includes(marker)) throw Error();
      return files;
    });
    console.log(JSON.stringify(rows));`;
  const response = run([], renderTemplates);
  expect(response.status).toBe(0);
  const [automatic, manual, host] = JSON.parse(response.stdout);
  expect(automatic.Caddyfile).toContain('https://prism.test {');
  expect(automatic.Caddyfile).not.toContain('auto_https off');
  expect(manual.Caddyfile).toContain('tls /certs/fullchain.pem /certs/privkey.pem');
  expect(manual.Caddyfile).toContain('header_up Host prism.test:18443');
  expect(manual.Caddyfile).toContain('reverse_proxy 127.0.0.1:8787');
  expect(host['prism.caddy']).toContain('https://prism.test:8443 {');
  expect(host['prism.caddy']).toContain('reverse_proxy 127.0.0.1:17003');
  expect(host['prism.nginx']).toContain('proxy_pass http://127.0.0.1:17003;');
  expect(host['prism.nginx']).toContain('proxy_buffering off;');
  expect(host['prism.nginx']).toContain('if ($uri = /health) { add_header X-Prism-Gateway ');
  for (const snippet of [automatic.Caddyfile, manual.Caddyfile, host['prism.caddy'], host['prism.nginx']]) {
    expect(snippet).toContain('X-Prism-Gateway ' + '0123456789abcdef'.repeat(2));
    expect(snippet).toContain('X-Prism-Proxy-Token synthetic-placeholder');
    expect(snippet).toContain('X-Forwarded-Proto https');
  }
});

test.each([
  ['--mcp'], ['--https'], ['--https', 'https://prism.test'], ['--proxy', 'example.test/path'],
  ['--https', '127.0.0.1'], ['--https', '*.test'], ['--https', 'a..test'], ['--https', '-name.test'],
  ['--port', '0'], ['--port', '65536'], ['--port', '0x10'], ['--port', '1234', '--port', '1235'],
  [...managed, ...external], [...managed, '--port', '8443'], [...managed, '--upstream', '17000'],
  [...external, '--upstream', '80'], [...external, '--port', '8443', '--upstream', '8443'],
  [...external, '--port', '18789', '--upstream', '18789'],
  [...managed, '--cert-dir', 'relative'], [...managed, '--cert-dir', '/'], [...managed, '--cert-dir', '/tmp/../srv'],
  [...managed, '--cert-dir', '///'], [...managed, '--cert-dir', '/srv/tls/./'], [...managed, '--cert-dir', '/srv//tls/'],
  [...external, '--cert-dir', '/srv/tls'], ['--bind', '0.0.0.0'], [...managed, '--bind', '127.0.0.1'],
  [...managed, ...clients], [...managed, '--mcp', ...clients, ...clients], [...managed, '--mcp', '--oauth-client', 'incomplete'],
  [...external, '--mcp', '--oauth-client', 'demo', 'http://client.test/cb'],
  [...external, '--mcp', '--oauth-client', 'demo', 'https://client.test/cb?state=secret'],
  [...external, '--mcp', '--oauth-client', 'demo', 'https://prism.test/auth/cb'],
  ['--unknown', 'unexpected'], [...managed, '--mcp', '--mcp'],
])('invalid deployment arguments are rejected without echoing inputs (%#)', (...args) => {
  const result = run(args);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe('Invalid deployment options or gateway configuration. Check the HTTPS name, ports, OAuth clients and gateway volume.');
});
