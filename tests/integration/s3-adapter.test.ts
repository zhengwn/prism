import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempDisposableSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { expect, onTestFinished, test, vi } from 'vitest';
import { s3FromEnv } from '../../apps/server/src/s3.js';

const unavailable = /^S3 object unavailable\.$/;
const invalid = /^Invalid Prism S3 configuration\.$/;
const hash = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
const descriptor = (bytes: Uint8Array) => ({ size: bytes.byteLength, sha256: hash(bytes) });

function config(endpoint = 'https://storage.example.invalid') {
  const temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), 'prism-s3-'));
  const access = join(temp.path, 'access');
  const secret = join(temp.path, 'secret');
  const accessKey = randomBytes(16).toString('hex');
  writeFileSync(access, accessKey + '\n', { mode: 0o400 });
  writeFileSync(secret, randomBytes(32).toString('base64'), { mode: 0o600 });
  vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', join(temp.path, 'absent'));
  vi.stubEnv('AWS_CONFIG_FILE', join(temp.path, 'absent'));
  vi.stubEnv('AWS_EC2_METADATA_DISABLED', 'true');
  onTestFinished(() => { vi.unstubAllEnvs(); temp.remove(); });
  const env = {
    PRISM_S3_ENDPOINT: endpoint, PRISM_S3_REGION: 'test-1', PRISM_S3_BUCKET: 'prism-test',
    PRISM_S3_ACCESS_KEY_ID_FILE: access, PRISM_S3_SECRET_ACCESS_KEY_FILE: secret,
  };
  return { env, directory: temp.path, access, accessKey, secret };
}

function open(env: NodeJS.ProcessEnv) {
  const backend = s3FromEnv(env)!;
  onTestFinished(() => backend.close());
  return backend;
}

type Respond = (request: IncomingMessage, reply: ServerResponse, bytes: Buffer) => void;

async function serve(respond: Respond, host = '127.0.0.1') {
  const calls: string[] = [];
  const server = createServer(async (request, reply) => {
    const bytes = await buffer(request);
    calls.push(request.method!);
    respond(request, reply, bytes);
  });
  server.listen(0, host);
  await once(server, 'listening');
  onTestFinished(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  const endpoint = 'http://' + (host === '::1' ? '[::1]' : host) + ':' + address.port;
  return { endpoint, calls };
}

test('S3 is opt-in, rejects partial configuration and fingerprints only the canonical destination', () => {
  const { env, secret } = config();
  expect(s3FromEnv({})).toBeUndefined();
  expect(s3FromEnv({ AWS_ACCESS_KEY_ID: randomBytes(8).toString('hex') })).toBeUndefined();
  for (const key of Object.keys(env)) {
    const partial: NodeJS.ProcessEnv = { ...env };
    delete partial[key];
    expect(() => s3FromEnv(partial)).toThrow(invalid);
    expect(() => s3FromEnv({ ...env, [key]: '' })).toThrow(invalid);
  }
  const backend = open(env);
  const fingerprint = hash(JSON.stringify(['prism-s3-v1', env.PRISM_S3_ENDPOINT, env.PRISM_S3_REGION, env.PRISM_S3_BUCKET]));
  expect(backend.fingerprint).toBe(fingerprint);
  expect(JSON.stringify(backend)).toBe(JSON.stringify({ fingerprint }));
  writeFileSync(secret, randomBytes(32).toString('base64') + '\n');
  expect(open({ ...env, PRISM_S3_ENDPOINT: env.PRISM_S3_ENDPOINT + '/' }).fingerprint).toBe(fingerprint);
  for (const change of [{ PRISM_S3_REGION: 'auto' }, { PRISM_S3_BUCKET: 'another.bucket' },
    { PRISM_S3_ENDPOINT: 'https://storage.example.invalid:9443' }]) {
    expect(open({ ...env, ...change }).fingerprint).not.toBe(fingerprint);
  }
});

test('configuration rejects ambiguous origins, path injection and invalid bucket or region names', () => {
  const { env } = config();
  for (const endpoint of [
    'http://example.invalid:80', 'http://localhost:9010', 'http://[::1]', 'http://[::1]:0001',
    'http://127.0.0.1', 'http://127.0.0.1:0', 'http://127.0.0.1:65536', 'http://127.0.0.1:080',
    'http://127.1:9080', 'http://127.0.0.2:9000', 'http://127.0.0.1:9000/%2e%2e', 'http://[::ffff:127.0.0.1]:9000',
    'https://user:secret@example.invalid', 'https://example.invalid/path', 'https://example.invalid:0',
    'https://example.invalid:080', 'https://example.invalid//', 'https://example.invalid?a=1', 'https://example.invalid#',
    'https://*.example.invalid', 'https://example.invalid\n', 'file:///tmp',
  ]) expect(() => s3FromEnv({ ...env, PRISM_S3_ENDPOINT: endpoint })).toThrow(invalid);
  for (const bucket of ['no', '../bucket', 'name/other', 'a..b', '0.0.0.0', 'bad_key', 'Xyz', '-bad', 'a'.repeat(64)]) {
    expect(() => s3FromEnv({ ...env, PRISM_S3_BUCKET: bucket })).toThrow(invalid);
  }
  for (const region of ['a/b', '.region', 'US', 'a b', 'bad\nregion', 'x'.repeat(64)]) {
    expect(() => s3FromEnv({ ...env, PRISM_S3_REGION: region })).toThrow(invalid);
  }
});

test('only small private credential files at canonical paths are read, without logging their values', () => {
  const { env, directory, secret, access } = config();
  const link = join(directory, 'link');
  const indirect = join(directory, 'indirect');
  symlinkSync(secret, link);
  symlinkSync(directory, indirect);
  for (const path of ['secret', directory, link, join(indirect, 'secret'), join(directory, 'missing'), access]) {
    expect(() => s3FromEnv({ ...env, PRISM_S3_SECRET_ACCESS_KEY_FILE: path })).toThrow(invalid);
  }
  chmodSync(secret, 0o644);
  expect(() => s3FromEnv(env)).toThrow(invalid);
  chmodSync(secret, 0o600);
  for (const text of ['', 'a\r\n', 'one\ntwo', 'a\n\n', 'a b', 'x\0y', 'é', 'x'.repeat(257)]) {
    writeFileSync(secret, text);
    expect(() => s3FromEnv(env)).toThrow(invalid);
  }
  writeFileSync(secret, randomBytes(32).toString('base64'));
  chmodSync(access, 0o600);
  for (const text of ['a/b', 'bad:header', 'a\nb', '\tkey', 'x'.repeat(129)]) {
    writeFileSync(access, text);
    expect(() => s3FromEnv(env)).toThrow(invalid);
  }
});

test.each(['127.0.0.1', '::1'])('signed requests to %s use path-style conditional writes and verify new and existing bytes', async host => {
  const trap = await serve((_request, reply) => reply.writeHead(502).end());
  vi.stubEnv('HTTP_PROXY', trap.endpoint);
  vi.stubEnv('NO_PROXY', '');
  vi.stubEnv('AWS_ENDPOINT_URL_S3', trap.endpoint);
  vi.stubEnv('AWS_REGION', 'other');
  vi.stubEnv('AWS_ACCESS_KEY_ID', randomBytes(16).toString('hex'));
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', randomBytes(32).toString('base64'));
  vi.stubEnv('AWS_SESSION_TOKEN', randomBytes(32).toString('hex'));
  const bytes = Buffer.concat([Buffer.from('证据\0'), randomBytes(8192)]);
  const file = descriptor(bytes);
  const received: { path: string; signed: boolean; conditional: boolean; content: Buffer }[] = [];
  let stored: Buffer | undefined;
  const remote = await serve((request, reply, content) => {
    const auth = request.headers.authorization ?? '';
    received.push({
      path: request.url!.split('?')[0]!, content,
      signed: auth.startsWith('AWS4-HMAC-SHA256 Credential=' + accessKey + '/')
        && auth.includes('/test-1/s3/aws4_request') && !request.headers['x-amz-security-token'],
      conditional: request.headers['if-none-match'] === '*',
    });
    if (request.method === 'GET') return reply.end(stored);
    if (stored) return reply.writeHead(412).end('already stored');
    stored = content;
    reply.writeHead(200).end();
  }, host);
  const { env, accessKey } = config(remote.endpoint + '/');
  const backend = open(env);
  const reusable = Buffer.from(bytes);
  const writing = backend.put(file, reusable);
  reusable.fill(0);
  await writing;
  await backend.put(file, bytes);
  expect(await backend.get(file)).toEqual(bytes);
  expect(remote.calls).toEqual(['PUT', 'GET', 'PUT', 'GET', 'GET']);
  for (const [i, item] of received.entries()) {
    expect(item.path).toBe('/prism-test/prism/objects/' + file.sha256);
    expect(item.signed).toBe(true);
    expect(item.conditional).toBe(remote.calls[i] === 'PUT');
    expect(item.content).toEqual(remote.calls[i] === 'PUT' ? bytes : Buffer.alloc(0));
  }
  expect(trap.calls).toHaveLength(0);
});

test('invalid metadata or content fails locally, empty bytes round-trip, and close prevents later access', async () => {
  const remote = await serve((_request, reply) => reply.end());
  const backend = open(config(remote.endpoint).env);
  const empty = Buffer.alloc(0);
  const file = descriptor(empty);
  for (const bad of [{ ...file, size: -1 }, { ...file, size: 0.5 }, { ...file, sha256: '../other' },
    { ...file, sha256: file.sha256.toUpperCase() }]) {
    await expect(backend.get(bad)).rejects.toThrow(unavailable);
    await expect(backend.put(bad, empty)).rejects.toThrow(unavailable);
  }
  await expect(backend.put({ ...file, size: 1 }, empty)).rejects.toThrow(unavailable);
  await expect(backend.put(descriptor(Buffer.from('x')), Buffer.from('y'))).rejects.toThrow(unavailable);
  expect(remote.calls).toEqual([]);
  await backend.put(file, empty);
  backend.close();
  await expect(backend.get(file)).rejects.toThrow(unavailable);
  await expect(backend.put(file, empty)).rejects.toThrow(unavailable);
  expect(remote.calls).toEqual(['PUT', 'GET']);
});

test('an existing or newly accepted write with a mismatched read-back always fails without overwriting or deleting', async () => {
  const bytes = Buffer.from('original');
  let status = 200;
  const remote = await serve((request, reply) => {
    if (request.method === 'GET') return reply.end('replaced');
    reply.writeHead(status).end();
  });
  const backend = open(config(remote.endpoint).env);
  await expect(backend.put(descriptor(bytes), bytes)).rejects.toThrow(unavailable);
  status = 412;
  await expect(backend.put(descriptor(bytes), bytes)).rejects.toThrow(unavailable);
  expect(remote.calls).toEqual(['PUT', 'GET', 'PUT', 'GET']);
});

test('reads bound declared and chunked bytes, reject incomplete and corrupt bodies and hide server errors', async () => {
  const bytes = Buffer.from('original');
  const file = descriptor(bytes);
  let action: Respond;
  const remote = await serve((...args) => action(...args));
  const backend = open(config(remote.endpoint).env);
  const failures: Respond[] = [
    (_, reply) => reply.writeHead(200, { 'Content-Length': file.size + 1 }).flushHeaders(),
    (_, reply) => { reply.write(bytes); reply.write('!'); },
    (_, reply) => reply.end('short'),
    (_, reply) => reply.end('tampered'),
    (_, reply) => { reply.writeHead(200, { 'Content-Length': file.size }); reply.end('cut'); },
    (_, reply) => reply.writeHead(206).end(bytes),
    (_, reply) => reply.writeHead(403).end('<Error><Message>private diagnostic</Message></Error>'),
    (_, reply) => reply.writeHead(503).flushHeaders(),
    (_, reply) => reply.destroy(),
  ];
  for (action of failures) {
    const result = backend.get(file);
    await expect(result).rejects.toThrow(unavailable);
    await expect(result).rejects.not.toHaveProperty('cause');
  }
  expect(remote.calls).toHaveLength(failures.length);
});

test('neither redirects nor region hints can send credentials or content to a second origin', async () => {
  const trap = await serve((_request, reply) => reply.end());
  const remote = await serve((_request, reply) => reply.writeHead(301, {
    Location: trap.endpoint + '/bucket/object', 'x-amz-bucket-region': 'other-1',
  }).end('<Error><Code>PermanentRedirect</Code></Error>'));
  const backend = open(config(remote.endpoint).env);
  const bytes = Buffer.from('private');
  await expect(backend.get(descriptor(bytes))).rejects.toThrow(unavailable);
  await expect(backend.put(descriptor(bytes), bytes)).rejects.toThrow(unavailable);
  expect(remote.calls).toEqual(['GET', 'PUT']);
  expect(trap.calls).toHaveLength(0);
});
