export const agentAccess = ['read', 'create', 'write'] as const;
export type AgentAccess = typeof agentAccess[number];

export type AgentConnection = {
  id: string;
  name: string;
  rootId: string;
  rootTitle: string;
  rootTrashed?: true;
  suggestOnly?: true;
  access: AgentAccess;
  oauthClientId?: string;
  createdAt: number;
  revokedAt: number | null;
};

export type IssuedKey = { connection: AgentConnection; apiKey: string };
export type AgentDirectory = { endpoint: string; items: AgentConnection[] };
export type OAuthPrompt = { clientId: string; redirectUri: string; maxAccess: AgentAccess };
export type OAuthDecision = { approve: false } | { approve: true; rootId: string; name: string; access: AgentAccess };
export type OAuthRedirect = { redirect: string };
