import { get, type IncomingMessage } from 'node:http';
import { isHealth } from '@prism/contracts';
import { gatewayCredentials, serverPort } from './gateway.js';

// A container probe has no public DNS or certificate dependency. Use the
// same authenticated path as the proxy, without following redirects.
async function healthy(env: NodeJS.ProcessEnv) {
  if (env.PRISM_SERVER_CONTAINER !== '1' || env.PRISM_CONTAINER_GATEWAY !== '1') return false;
  const credentials = gatewayCredentials(env);
  if (!credentials) return false;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const request = get({
      hostname: '127.0.0.1', port: serverPort(env), path: '/health',
      agent: false, signal: AbortSignal.timeout(3000),
      headers: {
        host: new URL(credentials.origin).host,
        'x-forwarded-proto': 'https', 'x-forwarded-for': '127.0.0.1',
        'x-prism-proxy-token': credentials.token.toString('ascii'),
      },
    }, resolve);
    request.on('error', reject);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    return false;
  }
  let body = '';
  for await (const chunk of response.setEncoding('utf8')) {
    body += chunk;
    if (body.length > 4096) return false;
  }
  const result: unknown = JSON.parse(body);
  return isHealth(result) && result.status === 'ok';
}

// Docker records probe stdout and stderr. Never log headers, paths or exceptions.
process.exitCode = await healthy(process.env).catch(() => false) ? 0 : 1;
