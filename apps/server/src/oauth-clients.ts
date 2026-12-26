export type OAuthClient = { clientId: string; redirectUri: string };

export function oauthClientsFromEnv(env: NodeJS.ProcessEnv): OAuthClient[] | undefined {
  if (env.PRISM_OAUTH_CLIENTS === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(env.PRISM_OAUTH_CLIENTS);
    if (Array.isArray(value)) return value;
  } catch {
    // A parser error can include the operator's raw configuration.
  }
  throw new Error('PRISM_OAUTH_CLIENTS must be a JSON array of client registrations.');
}

export function registeredClients(list: OAuthClient[] | undefined, callback: string | undefined, httpsOrigin?: string) {
  if (callback !== undefined && list !== undefined) throw new Error('Choose one OAuth client configuration.');
  if (callback !== undefined) list = [{ clientId: 'prism-local', redirectUri: callback }];
  if (!list) return undefined;
  if (!list.length || list.length > 16) throw new Error('Register between 1 and 16 OAuth clients.');
  const clients = new Map<string, string>();
  const host = httpsOrigin && new URL(httpsOrigin).hostname;
  for (const item of list) {
    if (!item || typeof item !== 'object' || Object.keys(item).some(key => !['clientId', 'redirectUri'].includes(key))
        || typeof item.clientId !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(item.clientId)
        || Object.hasOwn(Object.prototype, item.clientId) || clients.has(item.clientId)) {
      throw new Error('Invalid or duplicate OAuth client ID.');
    }
    const uri = item.redirectUri;
    const url = typeof uri === 'string' && uri.length <= 1024 ? URL.parse(uri) : null;
    const local = url?.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && url.port !== '0';
    if (!url || url.href !== uri || url.username || url.password || /[?#]/.test(uri)
        || (/^\/(api|auth)(\/|$)/.test(url.pathname) && (local || url.hostname === host))
        || !(local || (httpsOrigin && url.protocol === 'https:' && url.port !== '0'))) {
      throw new Error('Require an exact loopback callback or an HTTPS callback behind the configured gateway.');
    }
    clients.set(item.clientId, uri);
  }
  return clients;
}
