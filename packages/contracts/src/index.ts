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
