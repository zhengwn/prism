import { afterEach, expect, test, vi } from 'vitest';
import { apiFetch, matchesRevision, requireSuccess, writeRevision } from '../../apps/web/src/lib/request.js';

const defaults = { credentials: 'same-origin', cache: 'no-store', redirect: 'error' };

function mockFetch() {
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response());
  vi.stubGlobal('fetch', send);
  return send;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('Web reads preserve escaped paths, omit write headers and keep the caller and timeout signals', async () => {
  const send = mockFetch();
  const caller = new AbortController();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  await apiFetch('/templates/a%2Fb?version=3', { signal: caller.signal, method: 'PATCH', body: undefined });
  const [url, first] = send.mock.calls[0]!;
  expect(url).toBe('/api/v1/templates/a%2Fb?version=3');
  expect(first).toEqual({ ...defaults, signal: expect.any(AbortSignal) });
  expect(timeout).toHaveBeenCalledWith(15_000);
  caller.abort();
  expect(first?.signal?.reason).toBe(caller.signal.reason);
  await apiFetch('/agents', { signal: new AbortController().signal, timeoutMs: 10_000 });
  expect(timeout).toHaveBeenLastCalledWith(10_000);
  deadline.abort();
  expect(send.mock.calls[1]![1]?.signal?.reason).toBe(deadline.signal.reason);
});

test('a Web write sends the caller’s exact payload once and never replays an unknown outcome', async () => {
  const send = mockFetch();
  const body = { requestId: 'same-id', baseVersion: 2, markdown: 'A\r\nB', removeAttachmentIds: ['old'] };
  const headers = { 'Content-Type': 'application/json', 'X-Prism-Request': 'web' };
  const lost = new TypeError('lost response');
  send.mockRejectedValueOnce(lost);
  await expect(apiFetch('/documents/test', { method: 'PATCH', body })).rejects.toBe(lost);
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]).toEqual(['/api/v1/documents/test', {
    ...defaults, signal: expect.any(AbortSignal), method: 'PATCH', headers, body: JSON.stringify(body),
  }]);
  const signal = AbortSignal.abort();
  await expect(apiFetch('/documents/test', { method: 'PATCH', signal, body })).rejects.toBe(signal.reason);
  expect(send).toHaveBeenCalledOnce();
  await apiFetch('/documents/test/restore', { body: { requestId: 'restore' } });
  expect(send.mock.calls[1]![1]).toMatchObject({ ...defaults, method: 'POST', headers, body: '{"requestId":"restore"}' });
});

test('binary chunks are sent unmodified and successful download streams remain unread', async () => {
  const send = mockFetch();
  const data = new Blob([new Uint8Array([0, 255, 1])]);
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  await apiFetch('/uploads/file?offset=0', { body: data, timeoutMs: 30_000 });
  const [, input] = send.mock.calls[0]!;
  expect(input?.body).toBe(data);
  expect(input?.headers).toEqual({ 'Content-Type': 'application/octet-stream', 'X-Prism-Request': 'web' });
  expect(timeout).toHaveBeenCalledWith(30_000);
  const download = new Response(data);
  await requireSuccess(download, Error);
  expect(download.bodyUsed).toBe(false);
});

test('Web errors preserve the domain error and latest revision, and do not parse expired sessions', async () => {
  class Conflict extends Error {
    constructor(reason: string, readonly latest?: { version: number }) { super(reason); }
  }
  const expired = new Response('missing session', { status: 401 });
  await expect(requireSuccess(expired, Conflict)).rejects.toThrow('expired');
  expect(expired.bodyUsed).toBe(false);
  const conflict = Response.json({ error: 'conflict', latest: { version: 3 } }, { status: 409 });
  await expect(requireSuccess(conflict, Conflict)).rejects.toMatchObject({
    constructor: Conflict, message: 'conflict', latest: { version: 3 },
  });
  const malformed = new Response('unconfirmed', { status: 502 });
  await expect(requireSuccess(malformed, Conflict)).rejects.toBeInstanceOf(SyntaxError);
});

test('an inconsistent HTTP error cannot replace a draft or acknowledge an unconfirmed write', async () => {
  class Failure extends Error {
    constructor(readonly reason: string, readonly latest?: { version: number }) { super(reason); }
  }
  for (const [status, payload] of [
    [503, { error: 'conflict', latest: { version: 3 } }],
    [502, { error: 'invalid' }],
    [404, { error: 'request_reused', latest: { version: 1 } }],
    [400, { error: 'invalid', latest: { version: 1 } }],
    [409, { error: 'conflict', latest: 'not a revision' }],
    [409, { error: 'conflict', latest: { version: -1 } }],
    [409, { error: { message: 'private gateway diagnostic' } }],
    [409, null],
  ] as const) {
    await expect(requireSuccess(Response.json(payload, { status }), Failure)).rejects.toMatchObject({
      reason: 'unavailable', latest: undefined,
    });
  }
  const latest = { version: 2, id: 'current' };
  for (const [status, error] of [[409, 'conflict'], [409, 'request_reused']] as const) {
    await expect(requireSuccess(Response.json({ error, latest }, { status }), Failure))
      .rejects.toMatchObject({ reason: error, latest });
  }
  for (const [status, error] of [[400, 'invalid'], [404, 'missing'], [409, 'stale_preview'], [413, 'too_large'],
    [429, 'limited'], [503, 'attachment_unavailable']] as const) {
    await expect(requireSuccess(Response.json({ error }, { status }), Failure)).rejects.toMatchObject({ reason: error });
  }
});

test('only the expected editable revision acknowledges a write and makes a usable conflict base', async () => {
  type Item = { id: string; version: number; markdown: string };
  class Failure extends Error {
    constructor(readonly reason: string, readonly latest?: Item) { super(reason); }
  }
  const send = mockFetch();
  const body = { requestId: 'one', baseVersion: 2 };
  const target = { id: 'item', version: 3, markdown: 'saved' };
  const valid = (item: Item) => typeof item.markdown === 'string';
  const save = () => writeRevision('/documents/item', { body, method: 'PATCH' }, Failure, 'item', valid);
  const unknown = { reason: 'unavailable', latest: undefined };
  for (const result of [null, { version: 3 }, { ...target, id: 'another' }, { id: 'item', version: 3 },
    { ...target, version: 2 }, { ...target, version: '3' }]) {
    send.mockResolvedValueOnce(Response.json(result));
    await expect(save()).rejects.toMatchObject(unknown);
    send.mockResolvedValueOnce(Response.json({ error: 'conflict', latest: result }, { status: 409 }));
    await expect(save()).rejects.toMatchObject(unknown);
  }
  const newer = { ...target, version: 8 };
  send.mockResolvedValueOnce(Response.json(newer));
  await expect(save()).rejects.toMatchObject(unknown);
  send.mockResolvedValueOnce(Response.json({ error: 'conflict', latest: newer }, { status: 409 }));
  await expect(save()).rejects.toMatchObject({ reason: 'conflict', latest: newer });
  send.mockResolvedValueOnce(Response.json(target));
  await expect(save()).resolves.toEqual(target);
  expect(send.mock.calls.every(([, options]) => options?.body === JSON.stringify(body))).toBe(true);

  const create = () => writeRevision('/documents', { body: { baseVersion: 0 } }, Failure, null, valid);
  send.mockResolvedValueOnce(Response.json({ error: 'request_reused', latest: newer }, { status: 409 }));
  await expect(create()).rejects.toMatchObject({ reason: 'request_reused', latest: newer });
  send.mockResolvedValueOnce(Response.json({ ...target, version: 1 }));
  await expect(create()).resolves.toMatchObject({ id: 'item', version: 1 });
  for (const id of ['', 'item/extra', 'x'.repeat(129), null]) expect(matchesRevision({ id, version: 1 })).toBe(false);
});
