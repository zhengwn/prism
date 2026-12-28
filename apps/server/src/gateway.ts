import { timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export type Gateway = {
  readonly origin: string;
  matchesToken(value: string): boolean;
};

const tokenHeader = 'x-prism-proxy-token';
const required = new Set(['host', tokenHeader, 'x-forwarded-for', 'x-forwarded-proto']);

function readToken(file: string) {
  if (!isAbsolute(file) || realpathSync.native(file) !== file) throw new Error('Invalid secret path');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || ![0o400, 0o600].includes(info.mode & 0o7777)
        || info.size < 64 || info.size > 65) throw new Error('Invalid secret file');
    // Bound the read even if the file grows between fstat and read.
    const bytes = Buffer.alloc(66);
    const count = readSync(fd, bytes);
    if (count !== info.size || !/^[0-9a-fA-F]{64}\n?$/.test(bytes.toString('latin1', 0, count))) {
      throw new Error('Invalid secret format');
    }
    return bytes.subarray(0, 64);
  } finally {
    closeSync(fd);
  }
}

function checkedOrigin(origin: string) {
  const url = URL.parse(origin);
  if (!url || url.protocol !== 'https:' || url.origin !== origin || url.port === '0'
      || url.hostname.includes('*')) throw new Error('Invalid gateway');
  return origin;
}

export function serverPort(env: NodeJS.ProcessEnv) {
  const port = Number(env.PRISM_SERVER_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PRISM_SERVER_PORT');
  return port;
}

// The local Web container listens on its internal port. Docker can publish
// it on a different loopback port, which is the one readers must see.
export function containerWebPort(env: NodeJS.ProcessEnv) {
  const value = env.PRISM_CONTAINER_WEB_PORT;
  if (value === undefined) return undefined;
  if (env.PRISM_SERVER_CONTAINER !== '1' || env.PRISM_CONTAINER_GATEWAY === '1'
      || env.PRISM_HTTPS_ORIGIN !== undefined || !/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) {
    throw new Error('Invalid PRISM_CONTAINER_WEB_PORT.');
  }
  return Number(value);
}

// Export jobs use only the configured origin, never request headers or proxy credentials.
export function readingOrigin(port: number, httpsOrigin?: string, vite = false) {
  if (httpsOrigin !== undefined) return checkedOrigin(httpsOrigin);
  if (vite) return 'http://127.0.0.1:5173';
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PRISM_SERVER_PORT');
  return new URL('http://127.0.0.1:' + port).origin;
}

// Only the server startup and the container health command need the raw token.
export function gatewayCredentials(env: NodeJS.ProcessEnv) {
  const { PRISM_HTTPS_ORIGIN: origin, PRISM_PROXY_SECRET_FILE: file } = env;
  if (origin === undefined && file === undefined) return undefined;
  try {
    if (!file || !origin) throw new Error('Invalid gateway');
    return { origin: checkedOrigin(origin), token: readToken(file) };
  } catch {
    throw new Error('Invalid PRISM_HTTPS_ORIGIN or PRISM_PROXY_SECRET_FILE.');
  }
}

export function gatewayFromEnv(env: NodeJS.ProcessEnv): Gateway | undefined {
  const credentials = gatewayCredentials(env);
  if (!credentials) return;
  // Keep the credential out of configuration dumps and exception messages.
  const { origin, token } = credentials;
  return {
    origin,
    matchesToken(value) {
      const supplied = Buffer.from(value);
      return supplied.length === token.length && timingSafeEqual(supplied, token);
    },
  };
}

function trusted(request: FastifyRequest, gateway: Gateway, host: string) {
  // Node can discard duplicate Host values. Inspect the wire headers before
  // Fastify and the OAuth provider interpret forwarded fields differently.
  const { headers, headersDistinct, rawHeaders } = request.raw;
  const token = headers[tokenHeader];
  delete headers[tokenHeader];
  delete headersDistinct?.[tokenHeader];
  const seen = new Set<string>();
  let valid = true;
  for (let i = rawHeaders.length - 2; i >= 0; i -= 2) {
    const name = rawHeaders[i]!.toLowerCase();
    if (name === tokenHeader) rawHeaders.splice(i, 2);
    if (required.has(name)) {
      if (seen.has(name)) valid = false;
      seen.add(name);
    } else if (name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-')) {
      valid = false;
    }
  }
  const ip = headers['x-forwarded-for'];
  return valid && seen.size === required.size && request.raw.socket.remoteAddress === '127.0.0.1'
    && headers.host === host && headers['x-forwarded-proto'] === 'https'
    && typeof ip === 'string' && !ip.includes('%') && isIP(ip) !== 0
    && typeof token === 'string' && gateway.matchesToken(token);
}

export function registerGateway(app: FastifyInstance, gateway: Gateway) {
  const host = new URL(gateway.origin).host;
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!trusted(request, gateway, host)) return reply.code(403).send({ error: 'forbidden' });
  });
}
