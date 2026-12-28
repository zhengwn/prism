import type { SQLOutputValue } from 'node:sqlite';
import type { Database } from './sqlite.js';
import { activeConnections } from './agents.js';

export function createTreeTables(db: Database) {
  db.exec(`
    ALTER TABLE libraries ADD COLUMN tree_version INTEGER NOT NULL DEFAULT 1 CHECK (tree_version > 0);
    CREATE UNIQUE INDEX agent_identity ON agent_connections(library_id, id);
    CREATE TABLE document_permissions (
      library_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      setting TEXT NOT NULL CHECK (setting IN ('none','read','write')),
      PRIMARY KEY (library_id, document_id, agent_id),
      FOREIGN KEY (library_id, document_id) REFERENCES documents(library_id, id),
      FOREIGN KEY (library_id, agent_id) REFERENCES agent_connections(library_id, id)
    ) STRICT;

    -- Seed the previous subtree grants before installing the version triggers.
    INSERT INTO document_permissions (library_id, document_id, agent_id, setting)
      SELECT library_id, root_id, id, CASE access WHEN 'read' THEN 'read' ELSE 'write' END
      FROM agent_connections WHERE revoked_at IS NULL;
    CREATE TRIGGER agent_root_permission AFTER INSERT ON agent_connections
      WHEN NEW.revoked_at IS NULL BEGIN
        INSERT INTO document_permissions (library_id, document_id, agent_id, setting)
          VALUES (NEW.library_id, NEW.root_id, NEW.id, CASE NEW.access WHEN 'read' THEN 'read' ELSE 'write' END);
      END;
    CREATE TRIGGER active_permission BEFORE INSERT ON document_permissions
      WHEN NOT EXISTS (SELECT 1 FROM agent_connections
        WHERE library_id=NEW.library_id AND id=NEW.agent_id AND revoked_at IS NULL)
      BEGIN SELECT RAISE(ABORT, 'inactive connection'); END;

    DROP TRIGGER fixed_parent;
    CREATE TRIGGER fixed_document_identity BEFORE UPDATE ON documents
      WHEN NEW.library_id<>OLD.library_id OR NEW.id<>OLD.id OR NEW.seq<>OLD.seq
      BEGIN SELECT RAISE(ABORT, 'immutable document identity'); END;
    CREATE TRIGGER valid_document_parent BEFORE UPDATE OF parent_id ON documents
      WHEN NEW.parent_id IS NOT NULL AND NEW.parent_id IS NOT OLD.parent_id BEGIN
        SELECT RAISE(ABORT, 'missing parent') WHERE NOT EXISTS (
          SELECT 1 FROM documents WHERE library_id=NEW.library_id AND id=NEW.parent_id
        );
        SELECT RAISE(ABORT, 'document cycle') WHERE EXISTS (
          WITH RECURSIVE ancestors(id) AS (
            SELECT NEW.parent_id
            UNION
            SELECT d.parent_id FROM documents d JOIN ancestors a ON d.id=a.id
              WHERE d.library_id=NEW.library_id AND d.parent_id IS NOT NULL
          )
          SELECT 1 FROM ancestors WHERE id=NEW.id
        );
      END;

    CREATE TRIGGER tree_document_added AFTER INSERT ON documents BEGIN
      UPDATE libraries SET tree_version=tree_version+1 WHERE id=NEW.library_id;
    END;
    CREATE TRIGGER tree_document_moved AFTER UPDATE OF parent_id ON documents
      WHEN NEW.parent_id IS NOT OLD.parent_id BEGIN
        UPDATE libraries SET tree_version=tree_version+1 WHERE id=NEW.library_id;
      END;
    -- The initial rule counts as the single change for a new connection.
    CREATE TRIGGER tree_rule_added AFTER INSERT ON document_permissions BEGIN
      UPDATE libraries SET tree_version=tree_version+1 WHERE id=NEW.library_id;
    END;
    CREATE TRIGGER tree_rule_changed AFTER UPDATE OF setting ON document_permissions
      WHEN NEW.setting<>OLD.setting BEGIN
        UPDATE libraries SET tree_version=tree_version+1 WHERE id=NEW.library_id;
      END;
    CREATE TRIGGER tree_rule_removed AFTER DELETE ON document_permissions BEGIN
      UPDATE libraries SET tree_version=tree_version+1 WHERE id=OLD.library_id;
    END;
    CREATE TRIGGER tree_agent_revoked AFTER UPDATE OF revoked_at ON agent_connections
      WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL BEGIN
        UPDATE libraries SET tree_version=tree_version+1 WHERE id=NEW.library_id;
      END;

    CREATE TABLE tree_requests (
      library_id TEXT NOT NULL REFERENCES libraries(id),
      request_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      result TEXT NOT NULL,
      PRIMARY KEY (library_id, request_id)
    ) STRICT;
    CREATE TRIGGER unused_tree_request BEFORE INSERT ON tree_requests
      WHEN EXISTS (SELECT 1 FROM revisions WHERE library_id=NEW.library_id AND request_id=NEW.request_id)
      BEGIN SELECT RAISE(ABORT, 'request already used'); END;
    CREATE TRIGGER unused_revision_request BEFORE INSERT ON revisions
      WHEN EXISTS (SELECT 1 FROM tree_requests WHERE library_id=NEW.library_id AND request_id=NEW.request_id)
      BEGIN SELECT RAISE(ABORT, 'request already used'); END;
    CREATE TRIGGER fixed_tree_request BEFORE UPDATE OF library_id, request_id ON tree_requests
      BEGIN SELECT RAISE(ABORT, 'immutable request identity'); END;
    CREATE TRIGGER fixed_revision_request BEFORE UPDATE OF library_id, request_id ON revisions
      BEGIN SELECT RAISE(ABORT, 'immutable request identity'); END;
  `);
}

type Setting = 'none' | 'read' | 'write';

function setting(value: SQLOutputValue | undefined): Setting {
  if (value === 'none' || value === 'read' || value === 'write') return value;
  throw new Error('Invalid document permission');
}

function access(value: SQLOutputValue | undefined): 'read' | 'create' | 'write' {
  if (value === 'read' || value === 'create' || value === 'write') return value;
  throw new Error('Invalid connection access');
}

function node(row: Record<string, SQLOutputValue>) {
  return { id: String(row.id), parentId: row.parent_id === null ? null : String(row.parent_id) };
}

function ruleNode(row: Record<string, SQLOutputValue>) {
  return { ...node(row), setting: row.setting === null ? null : setting(row.setting) };
}

export function treeStore(db: Database) {
  const active = `EXISTS (SELECT 1 FROM ${activeConnections} WHERE library_id=$library AND id=$agentId)`;
  const topology = db.prepare(`SELECT d.id, d.parent_id, p.setting FROM live_documents d
    LEFT JOIN document_permissions p ON p.library_id=d.library_id AND p.document_id=d.id AND p.agent_id=$agentId
      AND ${active}
    WHERE d.library_id=$library ORDER BY d.seq`);
  // UNION terminates even on a damaged cycle. Core checks that the path reaches a live root.
  const lineage = db.prepare(`WITH RECURSIVE path(id,parent_id) AS (
      SELECT id,parent_id FROM live_documents WHERE library_id=$library AND id=$id AND ${active}
      UNION
      SELECT d.id,d.parent_id FROM path CROSS JOIN live_documents d ON d.library_id=$library AND d.id=path.parent_id
    ) SELECT path.id,path.parent_id,p.setting FROM path
      LEFT JOIN document_permissions p ON p.library_id=$library AND p.document_id=path.id AND p.agent_id=$agentId`);
  // Under a visible parent only an explicit denial can hide a direct child.
  const hasChildren = `EXISTS (SELECT 1 FROM live_documents c
    LEFT JOIN document_permissions r ON r.library_id=c.library_id AND r.document_id=c.id AND r.agent_id=$agentId
    WHERE c.library_id=d.library_id AND c.parent_id=d.id AND r.setting IS NOT 'none') AS has_children`;
  const after = `d.seq > coalesce((SELECT seq FROM live_documents WHERE library_id=$library AND id=$cursor),0)`;
  const children = db.prepare(`SELECT d.id,d.parent_id,p.setting,${hasChildren} FROM live_documents d
    LEFT JOIN document_permissions p ON p.library_id=d.library_id AND p.document_id=d.id AND p.agent_id=$agentId
    WHERE d.library_id=$library AND d.parent_id=$parent AND p.setting IS NOT 'none' AND ${active} AND ${after}
    ORDER BY d.seq LIMIT $limit`);
  // Every visible entry point has an explicit rule. Start from the rules even in a large private library.
  const entries = db.prepare(`SELECT d.id,d.parent_id,p.setting,${hasChildren} FROM document_permissions p
    CROSS JOIN live_documents d ON d.library_id=p.library_id AND d.id=p.document_id
    WHERE p.library_id=$library AND p.agent_id=$agentId AND p.setting<>'none' AND ${active} AND ${after}
    ORDER BY d.seq`);
  const connection = db.prepare(`SELECT access FROM ${activeConnections} WHERE library_id=? AND id=?`);
  // Keep all parents and explicit rules. Unruled leaves only contribute to the
  // child count. A trashed child of a live parent is always a batch root.
  const scope = db.prepare(`WITH counts(id,n) AS (
      SELECT parent_id,count(*) FROM documents
        WHERE library_id=$library AND parent_id IS NOT NULL GROUP BY parent_id
      UNION ALL
      SELECT d.parent_id,-1 FROM trash_batches b
        CROSS JOIN documents d ON d.library_id=b.library_id AND d.id=b.root_id WHERE b.library_id=$library
      UNION ALL
      SELECT document_id,0 FROM document_permissions WHERE library_id=$library AND agent_id=$agentId
    )
    SELECT d.id,d.parent_id,sum(c.n) AS children,p.setting,r.title FROM counts c
      CROSS JOIN live_documents d ON d.library_id=$library AND d.id=c.id
      LEFT JOIN document_permissions p ON p.library_id=d.library_id AND p.document_id=d.id AND p.agent_id=$agentId
      LEFT JOIN revisions r ON r.library_id=p.library_id AND r.document_id=p.document_id AND r.version=d.current_version
    WHERE ${active} GROUP BY d.seq ORDER BY d.seq`);
  const nodes = db.prepare(`SELECT d.id, d.parent_id, r.title, r.version FROM live_documents d
    JOIN revisions r ON r.library_id=d.library_id AND r.document_id=d.id AND r.version=d.current_version
    WHERE d.library_id=? ORDER BY d.seq`);
  const agents = db.prepare(`SELECT id, name, access, suggest_only FROM ${activeConnections}
    WHERE library_id=? ORDER BY created_at DESC, id`);
  const rules = db.prepare(`SELECT p.document_id, p.agent_id, p.setting FROM document_permissions p
    JOIN ${activeConnections} a ON a.library_id=p.library_id AND a.id=p.agent_id
    JOIN live_documents d ON d.library_id=p.library_id AND d.id=p.document_id
    WHERE p.library_id=? ORDER BY p.document_id, p.agent_id`);
  const revision = db.prepare('SELECT tree_version FROM libraries WHERE id=?');
  const assign = db.prepare(`INSERT INTO document_permissions (library_id, document_id, agent_id, setting)
    VALUES (?, ?, ?, ?) ON CONFLICT(library_id, document_id, agent_id) DO UPDATE SET setting=excluded.setting`);
  const inherit = db.prepare('DELETE FROM document_permissions WHERE library_id=? AND document_id=? AND agent_id=?');
  const trashed = db.prepare('SELECT 1 FROM trash_members WHERE library_id=? AND document_id=?');
  const move = db.prepare(`UPDATE documents SET parent_id=$parentId,
      access=CASE WHEN $parentId IS NULL THEN 'private' ELSE 'inherit' END
    WHERE library_id=$library AND id=$id`);
  const replay = db.prepare('SELECT fingerprint, result FROM tree_requests WHERE library_id=? AND request_id=?');
  const record = db.prepare('INSERT INTO tree_requests (library_id, request_id, fingerprint, result) VALUES (?, ?, ?, ?)');
  function version(library: string) {
    const row = revision.get(library);
    if (!row) throw new Error('Missing library');
    return Number(row.tree_version);
  }
  return {
    version,
    topology(library: string, agentId: string) {
      return topology.all({ library, agentId }).map(ruleNode);
    },
    lineage(library: string, agentId: string, id: string) {
      return lineage.all({ library, agentId, id }).map(ruleNode);
    },
    *browse(library: string, agentId: string, parent: string | null, cursor: string | null, limit: number) {
      const rows = parent === null ? entries.iterate({ library, agentId, cursor })
        : children.iterate({ library, agentId, parent, cursor, limit });
      for (const row of rows) yield { ...ruleNode(row), hasChildren: row.has_children === 1 };
    },
    scope(library: string, agentId: string) {
      const agent = connection.get(library, agentId);
      if (!agent) return undefined;
      const nodes = scope.all({ library, agentId }).map(row => ({
        ...node(row), children: Number(row.children),
        rule: row.setting === null ? null : { setting: setting(row.setting), title: String(row.title) },
      }));
      return { access: access(agent.access), nodes };
    },
    snapshot(library: string) {
      return {
        treeVersion: version(library),
        nodes: nodes.all(library).map(row => ({ ...node(row), title: String(row.title), version: Number(row.version) })),
        agents: agents.all(library).map(row => ({
          id: String(row.id), name: String(row.name), access: access(row.access),
          ...(row.suggest_only === 1 && { suggestOnly: true as const }),
        })),
        rules: rules.all(library).map(row => ({
          documentId: String(row.document_id), agentId: String(row.agent_id), setting: setting(row.setting),
        })),
      };
    },
    setPermission(library: string, id: string, agentId: string, value: Setting | 'inherit') {
      if (trashed.get(library, id)) throw new Error('Missing document');
      if (value === 'inherit') inherit.run(library, id, agentId);
      else assign.run(library, id, agentId, value);
    },
    move(library: string, id: string, parentId: string | null) {
      if (!move.run({ library, id, parentId }).changes) throw new Error('Missing document');
    },
    replay(library: string, request: string) {
      const row = replay.get(library, request);
      return row && { fingerprint: String(row.fingerprint), result: String(row.result) };
    },
    record(library: string, request: string, fingerprint: string, result: string) {
      record.run(library, request, fingerprint, result);
    },
  };
}
