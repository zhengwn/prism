import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { addAbortSignal, Readable } from 'node:stream';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { ObjectBackend, StoredObject } from '@prism/core';

const digest = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const unavailable = () => new Error('S3 object unavailable.');
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
class AlreadyStored extends Error {}

function endpoint(raw: string) {
  const origin = raw.replace(/\/$/, '');
  const url = URL.parse(origin);
  const local = /^http:\/\/(?:127\.0\.0\.1|\[::1\]):[1-9]\d{0,4}$/.test(origin);
  if (!url || (!local && (url.protocol !== 'https:' || url.origin !== origin || url.port === '0'
      || (!url.hostname.startsWith('[') && !url.hostname.split('.').every(part => label.test(part)))))) {
    throw new Error('Invalid endpoint');
  }
  return url;
}

function credential(file: string, limit: number) {
  if (!isAbsolute(file) || realpathSync.native(file) !== file) throw new Error('Invalid credentials');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || ![0o400, 0o600].includes(info.mode & 0o7777)
        || info.size < 1 || info.size > limit + 1) throw new Error('Invalid credentials');
    const bytes = Buffer.alloc(limit + 2);
    const count = readSync(fd, bytes);
    const text = bytes.toString('latin1', 0, count).replace(/\n$/, '');
    if (count !== info.size || !text || text.length > limit || /[^!-~]/.test(text)) throw new Error('Invalid credentials');
    return text;
  } finally {
    closeSync(fd);
  }
}

function clientFor(url: URL, region: string, bucket: string, accessKeyId: string, secretAccessKey: string) {
  const client = new S3Client({
    endpoint: url.origin, region, credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true, disableHostPrefix: true, followRegionRedirects: false,
    disableMultiregionAccessPoints: true, disableS3ExpressSessionAuth: true, useArnRegion: false,
    useDualstackEndpoint: false, useFipsEndpoint: false, disableClockSkewCorrection: true,
    authSchemePreference: ['sigv4'], sigv4aSigningRegionSet: [], userAgentAppId: 'prism',
    maxAttempts: 1, defaultsMode: 'standard', retryMode: 'standard',
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: {
      httpAgent: new HttpAgent({ proxyEnv: {} }), httpsAgent: new HttpsAgent({ proxyEnv: {} }),
      connectionTimeout: 5000, requestTimeout: 30_000, throwOnRequestTimeout: true,
    },
  });
  // Check the final signed destination. Discard error bodies before the SDK parses or buffers them.
  client.middlewareStack.add(next => async args => {
    const wire = args.request as { protocol: string; hostname: string; port?: number; path: string; method: string };
    const port = url.protocol === 'https:' ? 443 : 80;
    if (wire.protocol !== url.protocol || wire.hostname !== url.hostname
        || (wire.port ?? port) !== Number(url.port || port)
        || !['GET', 'PUT'].includes(wire.method) || wire.path !== '/' + bucket + '/' + (args.input as { Key: string }).Key) {
      throw unavailable();
    }
    const result = await next(args);
    const { statusCode, body } = result.response as { statusCode: number; body: Readable };
    if (statusCode !== 200 && !(wire.method === 'PUT' && [201, 204].includes(statusCode))) {
      body.destroy();
      if (wire.method === 'PUT' && statusCode === 412) throw new AlreadyStored();
      throw unavailable();
    }
    return result;
  }, { name: 'prismStorageBoundary', step: 'deserialize', priority: 'low' });
  return client;
}

function backend(client: S3Client, bucket: string, fingerprint: string): ObjectBackend {
  let closed = false;
  function object({ size, sha256 }: StoredObject) {
    if (closed || !Number.isSafeInteger(size) || size < 0
        || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)) throw unavailable();
    return { Bucket: bucket, Key: 'prism/objects/' + sha256 };
  }

  async function get({ size, sha256 }: StoredObject) {
    try {
      const signal = AbortSignal.timeout(30_000);
      const response = await client.send(new GetObjectCommand(object({ size, sha256 })), { abortSignal: signal });
      if (!(response.Body instanceof Readable)) throw unavailable();
      const body = addAbortSignal(signal, response.Body);
      try {
        if (response.ContentLength !== undefined && response.ContentLength !== size) throw unavailable();
        const chunks: Uint8Array[] = [];
        let length = 0;
        for await (const chunk of body) {
          if (!(chunk instanceof Uint8Array) || chunk.byteLength > size - length) throw unavailable();
          length += chunk.byteLength;
          chunks.push(chunk);
        }
        if (length !== size) throw unavailable();
        const bytes = Buffer.concat(chunks, length);
        if (digest(bytes) !== sha256) throw unavailable();
        return bytes;
      } finally {
        body.destroy();
      }
    } catch {
      throw unavailable();
    }
  }
  return {
    fingerprint, get,
    async put({ size, sha256 }, bytes) {
      const target = object({ size, sha256 });
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== size) throw unavailable();
      // The caller may reuse its buffer while signing and sending proceed asynchronously.
      const body = Buffer.from(bytes);
      if (digest(body) !== sha256) throw unavailable();
      try {
        await client.send(new PutObjectCommand({
          ...target, Body: body, ContentLength: size, IfNoneMatch: '*', ContentType: 'application/octet-stream',
        }), { abortSignal: AbortSignal.timeout(30_000) });
      } catch (error) {
        if (!(error instanceof AlreadyStored)) throw unavailable();
      }
      await get({ size, sha256 });
    },
    close() {
      closed = true;
      client.destroy();
    },
  };
}

export function s3FromEnv(env: NodeJS.ProcessEnv): ObjectBackend | undefined {
  const { PRISM_S3_ENDPOINT: raw, PRISM_S3_REGION: region, PRISM_S3_BUCKET: bucket,
    PRISM_S3_ACCESS_KEY_ID_FILE: access, PRISM_S3_SECRET_ACCESS_KEY_FILE: secret } = env;
  if ([raw, region, bucket, access, secret].every(value => value === undefined)) return undefined;
  try {
    if (!raw || !region || !bucket || !access || !secret || access === secret || !label.test(region)
        || bucket.length < 3 || bucket.length > 63 || isIP(bucket) || !bucket.split('.').every(part => label.test(part))) {
      throw new Error('Invalid configuration');
    }
    const url = endpoint(raw);
    const accessKeyId = credential(access, 128);
    const secretAccessKey = credential(secret, 256);
    if (!/^[a-zA-Z0-9._-]+$/.test(accessKeyId) || accessKeyId === secretAccessKey) throw new Error('Invalid credentials');
    const fingerprint = digest(JSON.stringify(['prism-s3-v1', url.origin, region, bucket]));
    return backend(clientFor(url, region, bucket, accessKeyId, secretAccessKey), bucket, fingerprint);
  } catch {
    throw new Error('Invalid Prism S3 configuration.');
  }
}
