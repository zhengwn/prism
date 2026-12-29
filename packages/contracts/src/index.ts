/** The unauthenticated response deliberately omits paths, user data and credentials. */
export type Health = {
  service: 'prism';
  version: string;
  status: 'ok' | 'unavailable';
};

export function isHealth(value: unknown): value is Health {
  return typeof value === 'object' && value !== null
    && 'service' in value && value.service === 'prism'
    && 'version' in value && typeof value.version === 'string'
    && 'status' in value && (value.status === 'ok' || value.status === 'unavailable');
}

export type OwnerSetup = 'installer' | 'ubuntu' | 'compose' | 'source';

export type Session = (
  | { state: 'setup' | 'anonymous'; ownerSetup?: OwnerSetup }
  | { state: 'authenticated'; username: string; remainingMs: number }
) & { temporary?: true; localMcp?: true; gatewayMcp?: true };

export function isSession(value: unknown): value is Session {
  if (typeof value !== 'object' || !value || !('state' in value)) return false;
  if ('ownerSetup' in value && (value.state === 'authenticated' || 'temporary' in value ||
      (value.ownerSetup !== 'installer' && value.ownerSetup !== 'ubuntu'
        && value.ownerSetup !== 'compose' && value.ownerSetup !== 'source'))) return false;
  if ('temporary' in value && value.temporary !== true) return false;
  if ('localMcp' in value && value.localMcp !== true) return false;
  if ('gatewayMcp' in value && (value.gatewayMcp !== true || 'temporary' in value || 'localMcp' in value)) return false;
  return value.state === 'setup' || value.state === 'anonymous'
    || (value.state === 'authenticated' && 'username' in value && typeof value.username === 'string'
      && 'remainingMs' in value && typeof value.remainingMs === 'number'
      && Number.isSafeInteger(value.remainingMs) && value.remainingMs > 0);
}

export type AuthAction = 'setup' | 'recover' | 'login';
export const passwordLimits = { min: 15, max: 128 } as const;
export const usernameLimit = 64;

export * from './documents.js';

export * from './agents.js';

export * from './tree.js';

export * from './references.js';
export * from './templates.js';

export * from './sources.js';
export * from './attachment-inventory.js';
export * from './maintenance.js';

export * from './search.js';

export * from './skills.js';

export type ExportStatus = {
  state: 'disabled' | 'pending' | 'running' | 'current' | 'conflict' | 'failed';
  generation: number;
  completedGeneration: number | null;
  completedAt: number | null;
  files: number;
};

export * from './reviews.js';
