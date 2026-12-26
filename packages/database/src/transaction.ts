import type { Database } from './sqlite.js';

// Synchronous callbacks only. Never yield while holding SQLite's writer lock.
export function writer(db: Database) {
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
