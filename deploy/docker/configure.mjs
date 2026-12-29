// Runs via stdin inside the verification image. Only the gateway volume
// is writable. stdout is the public Compose configuration, never a token.
import { randomBytes } from 'node:crypto';
import { chownSync, existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const caddy = 'caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0';
const gatewayDir = '/run/prism-gateway';
const project = 'prism-v0-9-1';
const dnsName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function port(value) {
  if (!/^[1-9][0-9]{0,4}$/.test(value) || Number(value) > 65535) throw new Error('Invalid port');
  return Number(value);
}

export function parseOptions(args) {
  const options = new Map(), clients = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--oauth-client') {
      clients.push({ clientId: args[++i], redirectUri: args[++i] });
      continue;
    }
    if (!['--https', '--proxy', '--port', '--upstream', '--cert-dir', '--bind', '--mcp'].includes(flag) ||
        options.has(flag)) throw new Error('Unknown or repeated option');
    const value = flag === '--mcp' ? '1' : args[++i];
    if (!value || value.startsWith('--')) throw new Error('Missing value');
    options.set(flag, value);
  }
  const managed = options.has('--https');
  const external = options.has('--proxy');
  const domain = options.get('--https') ?? options.get('--proxy');
  const mcp = options.has('--mcp');
  const certs = options.get('--cert-dir')?.replace(/\/+$/, '');
  const bind = options.get('--bind') ?? '0.0.0.0';
  if ((managed && external) || (domain && !dnsName.test(domain))) throw new Error('Invalid HTTPS domain');
  if (mcp && !domain) throw new Error('MCP requires an HTTPS origin');
  if (clients.length && !mcp) throw new Error('OAuth requires MCP');
  if (options.has('--upstream') && !external) throw new Error('Only the host proxy selects an upstream');
  if (certs !== undefined && (!managed || !/^\/[a-zA-Z0-9_./-]+$/.test(certs) || resolve(certs) !== certs)) {
    throw new Error('Use a dedicated absolute TLS directory');
  }
  if (options.has('--bind') && (!certs || !['127.0.0.1', '0.0.0.0'].includes(bind))) throw new Error('Invalid bind address');
  const publicPort = port(options.get('--port') ?? (domain ? '443' : '18788'));
  if (managed && !certs && publicPort !== 443) throw new Error('Automatic HTTPS requires ports 80 and 443');
  const defaultUpstream = publicPort === 18789 ? '18790' : '18789';
  const upstream = external ? port(options.get('--upstream') ?? defaultUpstream) : 8787;
  if (external && (upstream < 1024 || upstream === publicPort)) throw new Error('Invalid upstream port');
  const origin = domain ? 'https://' + domain + (publicPort === 443 ? '' : ':' + publicPort) : undefined;
  // Non-secret identifier for detecting an old proxy route with the same
  // name. It is independent of the private upstream credential.
  const routeId = process.env.PRISM_ROUTE_ID ?? '';
  if (routeId && !/^[0-9a-f]{32}$/.test(routeId)) throw new Error('Invalid route ID');
  return { managed, external, domain, mcp, clients, certs, bind, publicPort, upstream, origin, routeId };
}

export function compose(options, arch) {
  const { managed, external, mcp, clients, certs, bind, publicPort, upstream, origin } = options;
  if (arch !== 'amd64' && arch !== 'arm64') throw new Error('Unsupported platform');
  const volumes = { 'verification-data': { external: true, name: project + '_verification-data' } };
  const prism = {
    image: 'prism-local:v0.9.1-' + arch, platform: 'linux/' + arch, pull_policy: 'never',
    restart: 'unless-stopped', init: true, volumes: ['verification-data:/data'],
    environment: { PRISM_SERVER_DATA_DIR: '/data/instance', PRISM_DOCKER_INSTALLER: '1' },
    healthcheck: { interval: '10s', timeout: '6s', retries: 8, start_period: '10s',
      test: ['CMD', 'node', '-e', "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"] },
  };
  const services = { prism };
  if (!origin) {
    prism.ports = ['127.0.0.1:' + publicPort + ':8787'];
    prism.environment.PRISM_CONTAINER_WEB_PORT = String(publicPort);
  } else {
    volumes.gateway = { external: true, name: project + '-gateway' };
    prism.volumes.push('gateway:' + gatewayDir + ':ro');
    prism.healthcheck.test = ['CMD', 'node', 'apps/server/dist/gateway-health.js'];
    Object.assign(prism.environment, {
      PRISM_CONTAINER_GATEWAY: '1', PRISM_GATEWAY_MCP: mcp ? '1' : '0',
      PRISM_SERVER_PORT: String(upstream), PRISM_HTTPS_ORIGIN: origin, PRISM_PROXY_SECRET_FILE: gatewayDir + '/token',
      ...(clients.length && { PRISM_OAUTH_CLIENTS: JSON.stringify(clients).replaceAll('$', () => '$$') }),
    });
    // A host proxy must reach only a host loopback listener. In managed
    // mode both containers share a network namespace, never a data volume.
    if (external) prism.network_mode = 'host';
    if (managed) {
      prism.ports = certs ? [bind + ':' + publicPort + ':443'] : ['0.0.0.0:80:80', '0.0.0.0:443:443'];
      volumes['caddy-data'] = { external: true, name: project + '_caddy-data' };
      services.caddy = {
        image: caddy, restart: 'unless-stopped', network_mode: 'service:prism',
        depends_on: { prism: { condition: 'service_healthy', restart: true } },
        command: ['caddy', 'run', '--config', gatewayDir + '/Caddyfile', '--adapter', 'caddyfile'],
        volumes: ['gateway:' + gatewayDir + ':ro', 'caddy-data:/data',
          ...(certs ? ['fullchain.pem', 'privkey.pem'].map(file => ({
            type: 'bind', source: certs + '/' + file, target: '/certs/' + file,
            read_only: true, bind: { create_host_path: false },
          })) : [])],
      };
    }
  }
  return { name: project, services, volumes,
    'x-prism': { mode: managed ? 'https' : external ? 'proxy' : 'local',
      origin: origin ?? 'http://127.0.0.1:' + publicPort, publicPort: String(publicPort),
      mcp: String(mcp), oauth: String(!!clients.length), certs: certs ?? '', routeId: options.routeId },
  };
}

export function proxyFiles({ domain, origin, upstream, certs, managed, routeId }, token) {
  const host = new URL(origin).host;
  const address = '127.0.0.1:' + upstream;
  // Caddy supplies forwarded headers itself; remove other client hints
  // before proxying. Keep the authorized public authority, including port.
  const site = `https://${managed ? domain : host} {
    ${certs ? 'tls /certs/fullchain.pem /certs/privkey.pem' : ''}
    request_header -Forwarded
    request_header -X-Forwarded-*
    request_header -X-Real-IP
    request_header -X-Prism-Proxy-Token
    reverse_proxy ${address} {
        ${routeId ? 'header_down X-Prism-Gateway ' + routeId : ''}
        header_up Host ${host}
        header_up -X-Forwarded-Host
        header_up X-Forwarded-For {remote_host}
        header_up X-Forwarded-Proto https
        header_up X-Prism-Proxy-Token ${token}
    }
}
`;
  const global = `{
    admin off
    persist_config off
    ${certs ? 'auto_https off' : ''}
    log default {
        exclude http.log.access http.log.error
    }
}
`;
  const nginx = `# Include only inside the dedicated TLS server for ${host}.
location / {
    if ($scheme != https) { return 403; }
    ${routeId ? 'if ($uri = /health) { add_header X-Prism-Gateway ' + routeId + ' always; }' : ''}
    proxy_pass http://${address};
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $http_host;
    proxy_set_header Forwarded "";
    proxy_set_header X-Real-IP "";
    proxy_set_header X-Forwarded-Host "";
    proxy_set_header X-Forwarded-Port "";
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Prism-Proxy-Token ${token};
    client_max_body_size 2m;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    access_log off;
}
`;
  return managed ? { Caddyfile: global + site } : { 'prism.caddy': site, 'prism.nginx': nginx };
}

function provision(options) {
  const path = gatewayDir + '/token';
  if (!existsSync(path)) {
    writeFileSync(path, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o400 });
    chownSync(path, 1000, 1000);
  }
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== 1000 || (stat.mode & 0o7777) !== 0o400 || stat.size !== 64) {
    throw new Error('Unexpected gateway credential');
  }
  const token = readFileSync(path, 'utf8');
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid gateway credential');
  for (const [file, data] of Object.entries(proxyFiles(options, token))) {
    const temporary = gatewayDir + '/' + randomBytes(16).toString('hex');
    writeFileSync(temporary, data, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, gatewayDir + '/' + file);
  }
}

if (import.meta.main) {
  try {
    const options = parseOptions(process.argv.slice(2));
    if (options.clients.length) {
      const { registeredClients } = await import(pathToFileURL(resolve('apps/server/dist/oauth-clients.js')).href);
      registeredClients(options.clients, undefined, options.origin);
    }
    const output = compose(options, process.arch === 'x64' ? 'amd64' : process.arch);
    if (process.env.PRISM_PROVISION === '1' && options.origin) provision(options);
    console.log(JSON.stringify(output, null, 2));
  } catch {
    console.error('Invalid deployment options or gateway configuration. Check the HTTPS name, ports, OAuth clients and gateway volume.');
    process.exitCode = 1;
  }
}
