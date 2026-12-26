import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { passwordLimits, usernameLimit, type AuthAction, type Session } from '@prism/contracts';

type Purpose = Exclude<AuthAction, 'login'>;
type Identity = { id: string; username: string };

export interface AuthStore {
  transaction<T>(work: () => T): T;
  owner(): (Identity & { credential: string }) | undefined;
  issue(purpose: Purpose, digest: string, expiresAt: number): void;
  accepts(purpose: Purpose, digest: string, now: number): boolean;
  clearCode(): void;
  createOwner(id: string, username: string, credential: string): void;
  resetPassword(id: string, credential: string): void;
  startSession(id: string, digest: string, expiresAt: number, now: number): void;
  session(digest: string, now: number): (Identity & { expiresAt: number }) | undefined;
  revoke(digest: string): void;
}

export const sessionLifetime = 12 * 60 * 60 * 1000;
const codeLifetime = 10 * 60 * 1000;
const secret = () => randomBytes(32).toString('base64url');
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

// v1 uses a fixed cost. Never accept KDF parameters from a request or the database.
function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 32, { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 ** 2 },
      (err, key) => err ? reject(err) : resolve(key));
  });
}

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  return ['scrypt-v1', salt, (await derive(password, salt)).toString('hex')].join('$');
}

async function verify(password: string, credential: string) {
  const [, salt, expected] = /^scrypt-v1\$([0-9a-f]{32})\$([0-9a-f]{64})$/.exec(credential) ?? [];
  return Boolean(salt && expected && timingSafeEqual(await derive(password, salt), Buffer.from(expected, 'hex')));
}

type Result = 'invalid' | 'denied' | { token: string; session: Session };

export class OwnerAuth {
  constructor(private readonly store: AuthStore, private readonly clock: () => number = Date.now) {}

  // Only the deployment CLI can request a new code.
  issueCode(purpose: Purpose) {
    return this.store.transaction(() => {
      if (Boolean(this.store.owner()) !== (purpose === 'recover')) return undefined;
      const code = secret();
      this.store.issue(purpose, digest(code), this.clock() + codeLifetime);
      return code;
    });
  }

  current(token: string | undefined) {
    return token ? this.store.session(digest(token), this.clock()) : undefined;
  }

  status(token: string | undefined): Session {
    const now = this.clock();
    const active = token && this.store.session(digest(token), now);
    if (active) return { state: 'authenticated', username: active.username, remainingMs: active.expiresAt - now };
    return { state: this.store.owner() ? 'anonymous' : 'setup' };
  }

  logout(token: string | undefined) {
    if (token) this.store.revoke(digest(token));
  }

  async authenticate(action: AuthAction, body: unknown, previous?: string): Promise<Result> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) return 'invalid';
    const input = body as Record<string, unknown>;
    const password = input.password;
    const username = typeof input.username === 'string' ? input.username.trim() : '';
    if (typeof password !== 'string' || !password || [...password].length > passwordLimits.max
        || /\p{Cs}/u.test(password) || (action !== 'login' && [...password].length < passwordLimits.min)
        || (action !== 'recover' && (!username || username.length > usernameLimit || /[\p{Cc}\p{Cs}]/u.test(username)))) {
      return 'invalid';
    }

    const owner = this.store.owner();
    if (action === 'login') {
      if (!owner || !await verify(password, owner.credential) || username !== owner.username) return 'denied';
      return this.store.transaction(() => {
        // A password reset may have completed during asynchronous verification.
        if (this.store.owner()?.credential !== owner.credential) return 'denied';
        return this.signIn(owner, previous);
      });
    }

    const code = digest(typeof input.code === 'string' ? input.code.trim() : '');
    if (!this.store.accepts(action, code, this.clock())) return 'denied';
    const credential = await hashPassword(password);
    return this.store.transaction(() => {
      if (!this.store.accepts(action, code, this.clock())) return 'denied';
      const existing = this.store.owner();
      if ((action === 'recover') !== Boolean(existing)) return 'denied';
      const user = existing ?? { id: randomUUID(), username };
      if (existing) this.store.resetPassword(existing.id, credential);
      else this.store.createOwner(user.id, username, credential);
      this.store.clearCode();
      return this.signIn(user, previous);
    });
  }

  private signIn(user: Identity, previous?: string): Result {
    const token = secret();
    const now = this.clock();
    this.logout(previous);
    this.store.startSession(user.id, digest(token), now + sessionLifetime, now);
    return { token, session: { state: 'authenticated', username: user.username, remainingMs: sessionLifetime } };
  }
}
