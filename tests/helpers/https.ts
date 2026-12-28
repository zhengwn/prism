import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gatewayFromEnv } from '../../apps/server/dist/gateway.js';

const loopback = '127.0.0.1';
type Options = { method?: string; headers?: http.OutgoingHttpHeaders; body?: string };

function forwarded(headers: http.IncomingHttpHeaders) {
  const skip = new Set([
    'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', 'x-real-ip', 'x-prism-proxy-token',
    ...(headers.connection ?? '').split(',').map(name => name.toLowerCase().trim()),
  ]);
  return Object.fromEntries(Object.entries(headers).filter(([name]) =>
    !skip.has(name) && !name.startsWith('forwarded') && !name.startsWith('x-forwarded-')));
}

// This fixture binds both ends to IPv4 loopback. The upstream is fixed by the test,
// never by a client URL. Each instance has a fresh certificate and proxy secret.
export async function startHttpsGateway(hostname: '127.0.0.1' | 'prism.test' = loopback) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'prism-tls-'));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'test.pem');
  const file = join(dir, 'token');
  const token = randomBytes(32).toString('hex');
  let proxy: https.Server | undefined;
  async function close() {
    if (!proxy?.listening) return;
    const closed = once(proxy, 'close');
    proxy.close();
    proxy.closeAllConnections();
    await closed;
  }
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=' + hostname,
      '-addext', 'subjectAltName=' + (hostname === loopback ? 'IP:' : 'DNS:') + hostname, '-keyout', key, '-out', cert,
    ], { stdio: 'ignore' });
    const ca = readFileSync(cert);
    writeFileSync(file, token, { mode: 0o600 });
    let port: number | undefined;
    proxy = https.createServer({ key: readFileSync(key), cert: ca }, (req, res) => {
      if (!port || req.socket.remoteAddress !== loopback || req.headers.host !== authority
          || req.headersDistinct.host?.length !== 1 || !req.url?.startsWith('/') || req.url.startsWith('//')) {
        res.writeHead(403, { 'Cache-Control': 'no-store' }).end();
        return;
      }
      const upstream = http.request({
        hostname: loopback, port, method: req.method, path: req.url, agent: false,
        headers: {
          ...forwarded(req.headers), host: authority, 'x-prism-proxy-token': token,
          'x-forwarded-proto': 'https', 'x-forwarded-for': req.socket.remoteAddress,
        },
      }, response => {
        res.writeHead(response.statusCode ?? 502, forwarded(response.headers));
        response.on('error', () => res.destroy());
        response.pipe(res);
      });
      upstream.on('error', () => {
        if (res.headersSent) res.destroy();
        else res.writeHead(502, { 'Cache-Control': 'no-store' }).end();
      });
      req.on('error', () => upstream.destroy());
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    });
    proxy.listen(0, loopback);
    await once(proxy, 'listening');
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('Missing test gateway address');
    const authority = hostname + ':' + address.port;
    const origin = 'https://' + authority;
    const gateway = gatewayFromEnv({ PRISM_HTTPS_ORIGIN: origin, PRISM_PROXY_SECRET_FILE: file })!;
    return {
      origin, gateway, ca, close,
      connect(upstream: string) {
        const url = new URL(upstream);
        if (url.hostname !== loopback || url.protocol !== 'http:' || !url.port || url.port === '0'
            || url.origin !== upstream) throw new Error('Expected a loopback test server');
        port = Number(url.port);
      },
      request(path: string, options: Options = {}): Promise<http.IncomingMessage> {
        return new Promise((resolve, reject) => {
          const client = https.request({
            hostname: loopback, port: address.port, ...(hostname !== loopback && { servername: hostname }),
            ca, path, agent: false, signal: AbortSignal.timeout(5000),
            method: options.method ?? (options.body === undefined ? 'GET' : 'POST'),
            headers: { host: authority, ...options.headers },
          }, resolve);
          client.on('error', reject);
          client.end(options.body);
        });
      },
    };
  } catch (error) {
    await close();
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
