import { once } from 'node:events';
import { createServer, globalAgent, type IncomingHttpHeaders, type ServerResponse } from 'node:http';
import { expect, onTestFinished, test, vi } from 'vitest';
import { embeddingFromEnv } from '../../apps/server/src/embedding.js';

const model = 'fixture/multilingual:v1';
const path = '/v1/embeddings';
const invalid = /^Invalid PRISM_EMBEDDING_URL or PRISM_EMBEDDING_MODEL\.$/;
const unavailable = /^Local embedding unavailable\.$/;
const provider = (url: string, name = model) => embeddingFromEnv({ PRISM_EMBEDDING_URL: url, PRISM_EMBEDDING_MODEL: name })!;

async function service(respond: (reply: ServerResponse) => void, host = '127.0.0.1') {
  const requests: { method: string | undefined; path: string | undefined; headers: IncomingHttpHeaders; body: string }[] = [];
  const server = createServer((request, reply) => {
    let body = '';
    request.setEncoding('utf8').on('data', (part: string) => { body += part; });
    request.on('end', () => {
      requests.push({ method: request.method, path: request.url, headers: request.headers, body });
      reply.setHeader('Content-Type', 'application/json');
      respond(reply);
    });
  });
  server.listen(0, host);
  await once(server, 'listening');
  onTestFinished(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing local port');
  const origin = 'http://' + (host === '::1' ? '[::1]' : host) + ':' + address.port;
  const { embed } = provider(origin + path);
  return { requests, origin, run: (input = ['测试材料'], signal = new AbortController().signal) => embed(input, signal) };
}

test('only a complete explicit loopback configuration enables embeddings and partitions the cache', () => {
  const url = 'http://127.0.0.1:80' + path;
  expect(embeddingFromEnv({})).toBeUndefined();
  expect(() => embeddingFromEnv({ PRISM_EMBEDDING_MODEL: model })).toThrow(invalid);
  expect(() => embeddingFromEnv({ PRISM_EMBEDDING_URL: url })).toThrow(invalid);
  for (const name of ['', ' ', ' model', 'end ', 'a\nb', 'a\u0000b', '\ud800', 'x'.repeat(257)]) {
    expect(() => provider(url, name)).toThrow(invalid);
  }
  const key = provider(url).key;
  expect(JSON.parse(key)).toEqual(['openai-embeddings-v1', url, model]);
  expect(provider(url).key).toBe(key);
  expect(provider(url, 'other').key).not.toBe(key);
  expect(provider('http://127.0.0.1:65535' + path).key).not.toBe(key);
  expect(provider('http://[::1]:80' + path).key).not.toBe(key);
});

test('URL spellings are validated before any normalization, credentials or routing', () => {
  const origin = 'http://127.0.0.1:8080';
  for (const bad of ['', 'http://127.0.0.1', 'https://127.0.0.1:8080', 'http://localhost:8080',
    'http://user:secret@127.0.0.1:8080', 'http://127.0.0.1:8080@elsewhere.invalid:80',
    'http://127.0.0.1:0', 'http://127.0.0.1:080', 'http://127.0.0.1:65536', 'http://127.0.0.2:8080',
    'http://127.1:8080', 'http://2130706433:8080', 'http://%31%32%37.0.0.1:8080', 'http://0x7f000001:8080',
    'http://[::]:8080', 'http://[::ffff:127.0.0.1]:8080', 'http://[0:0:0:0:0:0:0:1]:8080', 'http://[::1%25lo0]:8080',
    'http://192.0.2.8:8080', 'http://127.0.0.1.invalid:80', ' ' + origin, origin + '/..', origin + '/%2e%2e']) {
    expect(() => provider(bad + path)).toThrow(invalid);
  }
  for (const suffix of ['', '/', '/v1/%65mbeddings', path + '/', path + '#', path + '?secret', path + '\n']) {
    expect(() => provider(origin + suffix)).toThrow(invalid);
  }
});

test('a direct POST sends only model and inputs, then restores response order by index', async () => {
  const proxy = await service(reply => reply.writeHead(502).end());
  vi.stubEnv('HTTP_PROXY', proxy.origin);
  vi.stubEnv('NO_PROXY', '');
  const agent = vi.spyOn(globalAgent, 'createConnection');
  onTestFinished(() => { agent.mockRestore(); vi.unstubAllEnvs(); });
  const input = ['安装失败 🧪', 'Setup logs'];
  for (const host of ['127.0.0.1', '::1']) {
    const local = await service(reply => {
      reply.write('{"data":[');
      reply.end('{"index":1,"embedding":[3,4]},{"index":0,"embedding":[-2,0]}]}');
    }, host);
    expect(local.requests).toHaveLength(0);
    expect(await local.run(input)).toEqual([[-2, 0], [3, 4]]);
    expect(local.requests).toHaveLength(1);
    const request = local.requests[0]!;
    expect(request).toMatchObject({ method: 'POST', path, headers: {
      host: new URL(local.origin).host, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(request.body)),
    } });
    expect(request.headers.authorization).toBeUndefined();
    expect(request.headers.cookie).toBeUndefined();
    expect(request.headers['proxy-authorization']).toBeUndefined();
    expect(JSON.parse(request.body)).toEqual({ model, input });
  }
  expect(agent).not.toHaveBeenCalled();
  expect(proxy.requests).toHaveLength(0);
});

test('batch and input limits apply before sending and maximum dimensions are supported', async () => {
  const vector = Array<number>(4096).fill(1);
  const local = await service(reply => reply.end(JSON.stringify({
    data: Array.from({ length: 32 }, (_, index) => ({ index, embedding: vector })),
  })));
  for (const bad of [[], [''], Array<string>(33).fill('a'), ['x'.repeat(4097)], new Array<string>(2)]) {
    await expect(local.run(bad)).rejects.toThrow(unavailable);
  }
  await expect(local.run(['private'], AbortSignal.abort('private reason'))).rejects.toThrow(unavailable);
  expect(local.requests).toHaveLength(0);
  const result = await local.run(Array<string>(32).fill('字'.repeat(4096)));
  expect(result).toHaveLength(32);
  expect(result[31]).toEqual(vector);
  expect(local.requests).toHaveLength(1);
});

test('missing, duplicate, invalid or inconsistent vectors reject the whole batch', async () => {
  const a = { index: 0, embedding: [1, 2] };
  const b = { index: 1, embedding: [-1, 2] };
  let body = '';
  const local = await service(reply => reply.end(body));
  for (const data of [null, {}, [], [a], [a, b, b], [null, b], [a, a], [a, {}],
    ...['1', 0.5, -1, 2].map(index => [a, { ...b, index }]),
    ...[null, 'xx', [], [1], ['1', 2], [null, 2], [0, 0], [Number.MAX_VALUE, Number.MAX_VALUE],
      Array<number>(4097).fill(1)].map(embedding => [a, { index: 1, embedding }]),
  ]) {
    body = JSON.stringify({ data });
    await expect(local.run(['a', 'b'])).rejects.toThrow(unavailable);
  }
  body = '{"data":[{"index":0,"embedding":[1e999]}]}';
  await expect(local.run()).rejects.toThrow(unavailable);
});

test('redirects, server errors, truncated responses and parser errors cannot disclose private text', async () => {
  const redirected = await service(reply => reply.end('unexpected'));
  let respond: (reply: ServerResponse) => void;
  const local = await service(reply => respond(reply));
  const failures: typeof respond[] = [
    reply => reply.writeHead(307, { Location: redirected.origin + path }).end(),
    reply => reply.writeHead(101, { Connection: 'Upgrade', Upgrade: 'unexpected' }).end(),
    reply => reply.writeHead(503).end('private model details'),
    reply => reply.end('private invalid JSON'),
    reply => reply.destroy(),
    reply => reply.end(Buffer.from([0xff, 0xfe])),
    reply => { reply.writeHead(200, { 'Content-Length': 200 }); reply.end('incomplete'); },
  ];
  for (respond of failures) {
    const result = local.run(['private query']);
    await expect(result).rejects.toThrow(unavailable);
    await expect(result).rejects.not.toHaveProperty('cause');
  }
  expect(redirected.requests).toHaveLength(0);
  expect(local.requests).toHaveLength(failures.length);
});

test('both declared and streamed responses are bounded without waiting for the server to finish', async () => {
  const limit = 4 * 1024 * 1024;
  const declared = await service(reply => reply.writeHead(200, { 'Content-Length': limit + 1 }).flushHeaders());
  const streamed = await service(reply => { reply.write(Buffer.alloc(limit + 1, 32)); });
  await expect(declared.run()).rejects.toThrow(unavailable);
  await expect(streamed.run()).rejects.toThrow(unavailable);
});

test('caller cancellation and the batch deadline interrupt both connection and body waits', async () => {
  const caller = new AbortController();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  onTestFinished(() => { timeout.mockRestore(); });
  const stalled = await service(() => caller.abort('private cancellation reason'));
  await expect(stalled.run(['private text'], caller.signal)).rejects.toThrow(unavailable);
  const streaming = await service(reply => { reply.write('{"data":[', () => deadline.abort()); });
  await expect(streaming.run()).rejects.toThrow(unavailable);
  expect(timeout).toHaveBeenCalledWith(5000);
});
