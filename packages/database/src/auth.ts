import { writer } from './transaction.js';
import type { DatabaseSync } from 'node:sqlite';

export function createAuthTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      credential TEXT NOT NULL,
      is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0,1))
    ) STRICT;
    CREATE UNIQUE INDEX single_owner ON users(is_owner) WHERE is_owner = 1;
    CREATE TABLE owner_code (
      slot INTEGER PRIMARY KEY CHECK (slot = 1),
      purpose TEXT NOT NULL CHECK (purpose IN ('setup','recover')),
      digest TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE web_sessions (
      digest TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX session_expiry ON web_sessions(expires_at);
  `);
}

export function authStore(db: DatabaseSync) {
  const owner = db.prepare('SELECT id, username, credential FROM users WHERE is_owner = 1');
  const code = db.prepare('SELECT 1 FROM owner_code WHERE purpose = ? AND digest = ? AND expires_at > ?');
  const session = db.prepare(`
    SELECT users.id, username, expires_at FROM web_sessions JOIN users ON user_id = users.id
    WHERE digest = ? AND expires_at > ? AND is_owner = 1
  `);
  return {
    transaction: writer(db),
    owner() {
      const row = owner.get();
      return row && { id: String(row.id), username: String(row.username), credential: String(row.credential) };
    },
    issue(purpose: string, digest: string, expiresAt: number) {
      db.prepare('INSERT OR REPLACE INTO owner_code VALUES (1, ?, ?, ?)').run(purpose, digest, expiresAt);
    },
    accepts(purpose: string, digest: string, now: number) {
      return Boolean(code.get(purpose, digest, now));
    },
    createOwner(id: string, username: string, credential: string) {
      db.prepare('INSERT INTO users (id, username, credential, is_owner) VALUES (?, ?, ?, 1)')
        .run(id, username, credential);
    },
    resetPassword(id: string, credential: string) {
      db.prepare('UPDATE users SET credential = ? WHERE id = ?').run(credential, id);
      db.prepare('DELETE FROM web_sessions WHERE user_id = ?').run(id);
    },
    clearCode() {
      db.exec('DELETE FROM owner_code');
    },
    startSession(id: string, digest: string, expiresAt: number, now: number) {
      db.prepare('DELETE FROM web_sessions WHERE expires_at <= ?').run(now);
      db.prepare('INSERT INTO web_sessions (user_id, digest, expires_at) VALUES (?, ?, ?)').run(id, digest, expiresAt);
    },
    session(digest: string, now: number) {
      const row = session.get(digest, now);
      return row && { id: String(row.id), username: String(row.username), expiresAt: Number(row.expires_at) };
    },
    revoke(digest: string) {
      db.prepare('DELETE FROM web_sessions WHERE digest = ?').run(digest);
    },
  };
}
