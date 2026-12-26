import {
  OAuthError, OAuthErrorCode, bearerAuthChallengeResponse, buildOAuthProtectedResourceMetadata,
  getOAuthProtectedResourceMetadataUrl, verifyBearerToken, type OAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/server';
import { AgentError, type AgentSession } from '@prism/core';

type ResolvedToken = {
  clientId: string;
  audience: string;
  scopes: string[];
  expiresAt: number;
  session: AgentSession;
};

function scopedSession({ clientId, expiresAt, session, scopes }: ResolvedToken): AgentSession {
  const create = scopes.includes('prism:create');
  const write = create && scopes.includes('prism:write');
  return {
    authorize() {
      // Recheck the deadline and the connection inside every core operation, including retries.
      if (expiresAt <= Date.now() / 1000) throw new AgentError('unauthorized');
      const grant = session.authorize();
      if (grant.revokedAt !== null || grant.oauthClientId !== clientId) throw new AgentError('unauthorized');
      if (!create || grant.access === 'read') return { ...grant, access: 'read' };
      if (!write || grant.access === 'create') return { ...grant, access: 'create' };
      return grant;
    },
  };
}

export function createOAuthResource(origin: string, resolve: (token: string) => Promise<ResolvedToken | undefined>) {
  const resource = new URL('/mcp', origin);
  if (resource.origin !== origin || !['https:', 'http:'].includes(resource.protocol)) throw new Error('Invalid OAuth origin');
  const metadata: OAuthProtectedResourceMetadata = buildOAuthProtectedResourceMetadata({
    resourceServerUrl: resource,
    resourceName: 'Prism',
    scopesSupported: ['prism:read', 'prism:create', 'prism:write'],
    oauthMetadata: {
      issuer: origin, authorization_endpoint: origin + '/auth', token_endpoint: origin + '/token',
      revocation_endpoint: origin + '/token/revocation', response_types_supported: ['code'],
    },
  });
  const challenge = {
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource), requiredScopes: ['prism:read'],
  };

  async function authenticate(header: string | undefined): Promise<AgentSession | Response> {
    try {
      // The SDK splits on spaces. Reject extra credentials before looking up the token.
      if (!header || !/^Bearer [A-Za-z0-9._~+/-]+=*$/i.test(header)) throw new AgentError('unauthorized');
      let granted: AgentSession | undefined;
      await verifyBearerToken(header, {
        ...challenge, expectedResource: resource,
        verifier: {
          async verifyAccessToken(token) {
            const value = await resolve(token);
            if (!value || value.audience !== resource.href || !value.clientId || !Array.isArray(value.scopes)
                || !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= Date.now() / 1000) {
              throw new AgentError('unauthorized');
            }
            const { clientId, scopes, expiresAt } = value;
            granted = scopedSession(value);
            return { token, clientId, scopes, expiresAt, resource };
          },
        },
      });
      if (!granted) throw new AgentError('unauthorized');
      granted.authorize();
      return granted;
    } catch (error) {
      // Do not expose a resolver's exception text in the JSON body or challenge header.
      if (error instanceof OAuthError && error.code === OAuthErrorCode.InsufficientScope) {
        return bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InsufficientScope, 'Insufficient scope'), challenge);
      }
      if ((error instanceof AgentError && error.reason === 'unauthorized')
          || (error instanceof OAuthError && error.code === OAuthErrorCode.InvalidToken)) {
        return bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, 'Invalid token'), challenge);
      }
      return Response.json({ error: 'unavailable' }, { status: 503 });
    }
  }

  return { metadata, authenticate };
}
