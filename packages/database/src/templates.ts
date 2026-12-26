import type { SQLOutputValue } from 'node:sqlite';
import type { PageMetadata, Property, Template, TemplateSummary } from '@prism/contracts';
import type { Database } from './sqlite.js';

export function createTemplateTables(db: Database) {
  db.exec(`
    CREATE TABLE template_versions (
      seq INTEGER PRIMARY KEY,
      library_id TEXT NOT NULL REFERENCES libraries(id),
      id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      markdown TEXT NOT NULL,
      fields TEXT NOT NULL CHECK (json_valid(fields) AND json_type(fields)='array'),
      updated_at INTEGER NOT NULL,
      UNIQUE (library_id,id,version)
    ) STRICT;
    CREATE TABLE template_grants (
      library_id TEXT NOT NULL,
      template_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      agent_id TEXT NOT NULL,
      PRIMARY KEY (library_id,template_id,version,agent_id),
      FOREIGN KEY (library_id,template_id,version) REFERENCES template_versions(library_id,id,version),
      FOREIGN KEY (library_id,agent_id) REFERENCES agent_connections(library_id,id)
    ) STRICT;
    CREATE TABLE revision_metadata (
      library_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      tags TEXT NOT NULL CHECK (json_valid(tags) AND json_type(tags)='array'),
      properties TEXT NOT NULL CHECK (json_valid(properties) AND json_type(properties)='array'),
      template_id TEXT,
      template_version INTEGER,
      PRIMARY KEY (library_id,document_id,version),
      CHECK ((template_id IS NULL) = (template_version IS NULL)),
      FOREIGN KEY (library_id,document_id,version) REFERENCES revisions(library_id,document_id,version),
      FOREIGN KEY (library_id,template_id,template_version) REFERENCES template_versions(library_id,id,version)
    ) STRICT;
  `);
}

type Row = Record<string, SQLOutputValue>;
function summary(row: Row): TemplateSummary {
  return {
    id: String(row.id), version: Number(row.version), name: String(row.name),
    description: String(row.description), updatedAt: Number(row.updated_at),
  };
}

export function pageMetadata(row: Row): PageMetadata {
  if (row.tags === null) return {};
  const tags: string[] = JSON.parse(String(row.tags));
  const properties: Property[] = JSON.parse(String(row.properties));
  return {
    ...(tags.length && { tags }), ...(properties.length && { properties }),
    ...(row.template_id !== null && { template: { id: String(row.template_id), version: Number(row.template_version) } }),
  };
}

export function templateStore(db: Database, index: (library: string, id: string, version: number, value: PageMetadata) => void) {
  const current = '(SELECT max(h.version) FROM template_versions h WHERE h.library_id=t.library_id AND h.id=t.id)';
  // A grant on the latest definition never exposes past drafts or other connections.
  const permitted = `($agent IS NULL OR (t.version=${current} AND EXISTS (
    SELECT 1 FROM template_grants g JOIN agent_connections a ON a.library_id=g.library_id AND a.id=g.agent_id
    WHERE g.library_id=t.library_id AND g.template_id=t.id AND g.version=t.version
      AND a.id=$agent AND a.revoked_at IS NULL)))`;
  const list = db.prepare(`SELECT t.id, t.name, t.description, t.version, t.updated_at FROM template_versions t
    WHERE t.library_id=$library AND t.version=${current} AND ${permitted}
    AND ($after IS NULL OR t.id>$after) ORDER BY t.id LIMIT $limit`);
  const lookup = db.prepare(`SELECT t.* FROM template_versions t
    WHERE t.library_id=$library AND t.id=$id AND t.version=coalesce($version, ${current}) AND ${permitted}`);
  const readers = db.prepare(`SELECT g.agent_id FROM template_grants g
    JOIN agent_connections a ON a.library_id=g.library_id AND a.id=g.agent_id
    WHERE g.library_id=? AND g.template_id=? AND g.version=? AND a.revoked_at IS NULL ORDER BY g.agent_id`);
  const agents = db.prepare(`SELECT id,name FROM agent_connections
    WHERE library_id=? AND revoked_at IS NULL ORDER BY created_at DESC, id`);
  const insert = db.prepare(`INSERT INTO template_versions
    (library_id,id,version,name,description,markdown,fields,updated_at) VALUES (?,?,?,?,?,?,?,?)`);
  const allow = db.prepare('INSERT INTO template_grants(library_id,template_id,version,agent_id) VALUES (?,?,?,?)');
  const metadata = db.prepare(`INSERT INTO revision_metadata
    (library_id,document_id,version,tags,properties,template_id,template_version) VALUES(?,?,?,?,?,?,?)`);
  return {
    list(library: string, agent: string | null, after: string | null, limit: number) {
      return list.all({ library, agent, after, limit }).map(summary);
    },
    get(library: string, agent: string | null, id: string, version?: number): Template | undefined {
      const row = lookup.get({ library, agent, id, version: version ?? null });
      if (!row) return undefined;
      return {
        ...summary(row), fields: JSON.parse(String(row.fields)) as string[], markdown: String(row.markdown),
        agentIds: agent ? [] : readers.all(library, id, Number(row.version)).map(g => String(g.agent_id)),
      };
    },
    agents(library: string) {
      return agents.all(library).map(row => ({ id: String(row.id), name: String(row.name) }));
    },
    save(library: string, value: Template) {
      const { id, version, name, description, markdown, fields, updatedAt, agentIds } = value;
      insert.run(library, id, version, name, description, markdown, JSON.stringify(fields), updatedAt);
      for (const agent of agentIds) allow.run(library, id, version, agent);
    },
    metadata(library: string, id: string, version: number, value: PageMetadata) {
      if (!value.tags?.length && !value.properties?.length && !value.template) return;
      metadata.run(library, id, version, JSON.stringify(value.tags ?? []), JSON.stringify(value.properties ?? []),
        value.template?.id ?? null, value.template?.version ?? null);
      index(library, id, version, value);
    },
  };
}
