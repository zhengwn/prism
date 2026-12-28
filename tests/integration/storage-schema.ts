import type { Database } from '../../packages/database/src/sqlite.js';

export function schemaFifteen(db: Database) {
  db.exec(`DROP INDEX bindings_by_attachment; DROP INDEX attachments_by_content; DROP TABLE attachment_removals;
    DELETE FROM schema_migrations WHERE version=16; PRAGMA user_version=15;`);
}

export function schemaFourteen(db: Database) {
  schemaFifteen(db);
  db.exec(`DROP TABLE review_proposals; DROP TABLE revision_confirmations; DROP INDEX revisions_by_time;
    ALTER TABLE agent_connections DROP COLUMN suggest_only;
    DELETE FROM schema_migrations WHERE version=15; PRAGMA user_version=14;`);
}

// The delivery counters live on earlier content tables. Remove those triggers
// before turning a synthetic current database into a pre-delivery fixture.
export function schemaThirteen(db: Database) {
  schemaFourteen(db);
  for (const row of db.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'delivery_*'").all()) {
    db.exec('DROP TRIGGER "' + String(row.name).replaceAll('"', '""') + '"');
  }
  db.exec(`DROP TABLE export_files; DROP TABLE export_ledgers; DROP TABLE delivery_state;
    DELETE FROM schema_migrations WHERE version=14; PRAGMA user_version=13;`);
}
