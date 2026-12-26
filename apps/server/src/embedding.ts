import { request, type IncomingMessage } from 'node:http';
import type { EmbeddingProvider } from '@prism/core';

const maxResponseBytes = 4 * 1024 * 1024;
const endpoint = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9]\d{0,4})\/v1\/embeddings$/;

async function post(hostname: string, port: number, body: string, signal: AbortSignal): Promise<unknown> {
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    // Connect to the literal loopback address directly, outside the global proxy agent.
    const client = request({
      hostname, port, path: '/v1/embeddings', method: 'POST', agent: false, signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, resolve);
    client.on('error', reject);
    client.once('upgrade', (_, socket) => {
      socket.destroy();
      reject(new Error('Unexpected protocol upgrade'));
    });
    client.end(body);
  });
  if (response.statusCode !== 200 || Number(response.headers['content-length']) > maxResponseBytes) {
    response.destroy();
    throw new Error('Invalid response');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > maxResponseBytes) throw new Error('Response too large');
    chunks.push(chunk);
  }
  if (!response.complete) throw new Error('Incomplete response');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

function vectors(value: unknown, count: number): number[][] {
  if (!value || typeof value !== 'object' || !('data' in value) || !Array.isArray(value.data)
      || value.data.length !== count) throw new Error('Invalid batch');
  const result: number[][] = [];
  let dimensions = 0;
  for (const row of value.data as unknown[]) {
    if (!row || typeof row !== 'object' || !('index' in row) || !('embedding' in row)) throw new Error('Invalid row');
    const { index, embedding } = row;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count || result[index]
        || !Array.isArray(embedding) || !embedding.length || embedding.length > 4096
        || (dimensions && dimensions !== embedding.length) || !embedding.every(Number.isFinite)) {
      throw new Error('Invalid vector');
    }
    const norm = Math.hypot(...embedding);
    if (!norm || !Number.isFinite(norm)) throw new Error('Invalid norm');
    dimensions = embedding.length;
    result[index] = embedding;
  }
  return result;
}

export function embeddingFromEnv(env: NodeJS.ProcessEnv): EmbeddingProvider | undefined {
  const { PRISM_EMBEDDING_URL: url, PRISM_EMBEDDING_MODEL: model } = env;
  if (url === undefined && model === undefined) return undefined;
  // Validate the raw spelling before URL parsing can normalize alternative addresses or paths.
  const match = url && endpoint.exec(url);
  if (!match || Number(match[2]) > 65535 || !model || model.length > 256 || model.trim() !== model
      || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(model)) {
    throw new Error('Invalid PRISM_EMBEDDING_URL or PRISM_EMBEDDING_MODEL.');
  }
  const hostname = match[1] === '[::1]' ? '::1' : '127.0.0.1';
  const port = Number(match[2]);
  return {
    key: JSON.stringify(['openai-embeddings-v1', url, model]),
    async embed(inputs, signal) {
      try {
        signal.throwIfAborted();
        if (!Array.isArray(inputs) || !inputs.length || inputs.length > 32) throw new Error('Invalid batch');
        for (const text of inputs) {
          if (typeof text !== 'string' || !text.length || text.length > 4096) throw new Error('Invalid input');
        }
        const count = inputs.length;
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        const response = await post(hostname, port, JSON.stringify({ model, input: inputs }), deadline);
        deadline.throwIfAborted();
        return vectors(response, count);
      } catch {
        // Network errors, JSON diagnostics and cancellation reasons can contain private text.
        throw new Error('Local embedding unavailable.');
      }
    },
  };
}
