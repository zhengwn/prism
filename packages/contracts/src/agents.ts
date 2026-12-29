import type { DocumentRef, EffectiveAccess } from './tree.js';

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
/** Owner-only summary of the active grants. Individual OAuth tokens can be narrower. */
export type AgentScope = {
  agentId: string;
  visibleDocuments: number;
  documents: (DocumentRef & { access: EffectiveAccess; following: number; entry: boolean })[];
  sources: (DocumentRef & { access: AgentAccess })[];
  templates: { id: string; name: string; version: number }[];
  skills: { id: string; name: string; release: number }[];
};
export type OAuthPrompt = { clientId: string; redirectUri: string; maxAccess: AgentAccess; dynamic?: true };
export type OAuthDecision = { approve: false } | { approve: true; rootId: string; name: string; access: AgentAccess };
export type OAuthRedirect = { redirect: string };
