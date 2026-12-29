import type { Database } from './sqlite.js';
import { writer } from './transaction.js';

export function createOAuthTables(db: Database) {
  db.exec(`
    CREATE TABLE oauth_records (
      namespace TEXT NOT NULL CHECK (length(namespace) > 0),
      model TEXT NOT NULL CHECK (model IN ('Grant', 'AccessToken', 'RefreshToken')),
      digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^a-f0-9]*'),
      payload TEXT NOT NULL CHECK (json_valid(payload) AND json_type(payload) = 'object'),
      grant_digest TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER,
      -- A token can reference only a Grant in its own namespace, never another token.
      grant_model TEXT GENERATED ALWAYS AS ('Grant') VIRTUAL,
      PRIMARY KEY (namespace, model, digest),
      CHECK (model <> 'Grant' OR grant_digest = digest),
      FOREIGN KEY (namespace, grant_model, grant_digest)
        REFERENCES oauth_records(namespace, model, digest) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX oauth_grant_members ON oauth_records(grant_digest, namespace);
    CREATE INDEX oauth_expiry ON oauth_records(expires_at);
    CREATE TRIGGER revoke_oauth_credentials AFTER UPDATE OF revoked_at ON agent_connections
      WHEN OLD.oauth_client_id IS NOT NULL AND OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
      BEGIN
        DELETE FROM oauth_records WHERE grant_digest = OLD.key_digest;
      END;
  `);
}

export function oauthStore(db: Database) {
  const put = db.prepare(`INSERT INTO oauth_records
    (namespace, model, digest, payload, grant_digest, expires_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(namespace, model, digest) DO UPDATE
      SET payload=excluded.payload, expires_at=excluded.expires_at
      WHERE consumed_at IS NULL AND grant_digest=excluded.grant_digest`);
  // A token may outlive its grant in a snapshot or between pruning runs.
  const live = `namespace=$namespace AND model=$model AND digest=$digest AND expires_at>$now
    AND EXISTS (SELECT 1 FROM oauth_records g WHERE g.namespace=$namespace
      AND g.model='Grant' AND g.digest=oauth_records.grant_digest AND g.expires_at>$now)`;
  const find = db.prepare('SELECT payload, consumed_at FROM oauth_records WHERE ' + live);
  const consume = db.prepare('UPDATE oauth_records SET consumed_at=$now WHERE consumed_at IS NULL AND ' + live);
  const destroy = db.prepare('DELETE FROM oauth_records WHERE namespace=? AND model=? AND digest=?');
  const expireConnections = db.prepare(`UPDATE agent_connections SET key_digest=NULL, revoked_at=$now*1000
    WHERE oauth_client_id IS NOT NULL AND revoked_at IS NULL AND key_digest IN (
      SELECT expired.digest FROM oauth_records expired WHERE expired.model='Grant' AND expired.expires_at<=$now
        AND NOT EXISTS (SELECT 1 FROM oauth_records active WHERE active.model='Grant'
          AND active.grant_digest=expired.digest AND active.expires_at>$now)
    )`);
  const prune = db.prepare('DELETE FROM oauth_records WHERE expires_at<=?');
  const transaction = writer(db);
  return {
    // Only owner-approved, live grants carry a dynamic registration across restarts.
    // A restored database or a revoked connection cannot resurrect a client.
    registeredClients(now: number) {
      return db.prepare(`SELECT g.namespace, g.payload, g.expires_at
        FROM oauth_records g JOIN agent_connections c ON c.key_digest = g.digest
        WHERE g.model='Grant' AND g.expires_at > ? AND c.revoked_at IS NULL
          AND json_type(g.payload, '$.registration')='object'
          AND c.oauth_client_id=json_extract(g.payload, '$.clientId')`).all(now)
        .map(row => ({ namespace: String(row.namespace), payload: String(row.payload), expiresAt: Number(row.expires_at) }));
    },
    put(namespace: string, model: string, digest: string, payload: string, grantDigest: string, expiresAt: number) {
      put.run(namespace, model, digest, payload, grantDigest, expiresAt);
    },
    find(namespace: string, model: string, digest: string, now: number) {
      const row = find.get({ namespace, model, digest, now });
      return row && { payload: String(row.payload), consumedAt: row.consumed_at === null ? null : Number(row.consumed_at) };
    },
    consume(namespace: string, model: string, digest: string, now: number) {
      return consume.run({ namespace, model, digest, now }).changes === 1;
    },
    destroy(namespace: string, model: string, digest: string) {
      destroy.run(namespace, model, digest);
    },
    revoke(namespace: string, grantDigest: string) {
      destroy.run(namespace, 'Grant', grantDigest);
    },
    prune(now: number) {
      transaction(() => {
        expireConnections.run({ now });
        prune.run(now);
      });
    },
  };
}
