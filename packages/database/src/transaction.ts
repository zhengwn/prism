import type { Database } from './sqlite.js';

// Both transaction modes take synchronous callbacks only. No network waits inside SQLite.
export function writer(db: Database) {
  return transactional(db, 'BEGIN IMMEDIATE');
}

export function snapshot(db: Database) {
  return transactional(db, 'BEGIN');
}

function transactional(db: Database, begin: 'BEGIN' | 'BEGIN IMMEDIATE') {
  return function transaction<T>(work: () => T): T {
    // A read inside an existing transaction must see its uncommitted state and
    // leave the outer commit or rollback to the caller.
    if (begin === 'BEGIN' && db.isTransaction) return work();
    db.exec(begin);
    try {
      const value = work();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      // SQLite can roll the transaction back itself (for example on SQLITE_FULL).
      if (db.isOpen && db.isTransaction) {
        try {
          db.exec('ROLLBACK');
        } catch (rollback) {
          // Never let another request read a partially applied write on this connection.
          // Closing SQLite also releases the writer lock and rolls back uncommitted rows.
          const failures = [error, rollback];
          try {
            if (db.isOpen) db.close();
          } catch (close) {
            failures.push(close);
          }
          throw new AggregateError(failures, 'SQLite transaction and rollback failed.', { cause: rollback });
        }
      }
      throw error;
    }
  };
}
