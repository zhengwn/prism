import type { DatabaseSync } from 'node:sqlite';

// Synchronous callbacks only. Never yield while holding SQLite's writer lock.
export function writer(db: DatabaseSync) {
  return function transaction<T>(work: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
}
