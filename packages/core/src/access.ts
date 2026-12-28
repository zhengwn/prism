import { AgentError, type AgentGrant, type AgentSession } from './agents.js';
import { PageError } from './page-input.js';
import type { PageStore } from './page-store.js';
import { Visibility, type VisibilityStore } from './visibility.js';

export type Actor = string | AgentSession;
type Libraries = Pick<PageStore, 'library'>;

export function ownerLibrary(store: Libraries, owner: Actor) {
  if (typeof owner !== 'string') throw new AgentError('forbidden');
  const library = store.library(owner);
  if (!library) throw new PageError('missing');
  return library;
}

export type Scope = { owner: string; library: string } & (
  { grant?: never; visibility?: never } | { grant: AgentGrant; visibility: Visibility }
);

// Always resolve inside the current read snapshot or write transaction. A
// Visibility caches paths and grants for this call only, never across awaits.
export function accessScope(store: Libraries & VisibilityStore, actor: Actor): Scope {
  if (typeof actor === 'string') return { owner: actor, library: ownerLibrary(store, actor) };
  const grant = actor.authorize();
  const library = ownerLibrary(store, grant.owner);
  const visibility = Visibility.forAgent(store, library, grant.id, grant.access);
  return { library, owner: grant.owner, grant, visibility };
}
