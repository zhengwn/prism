import type { SkillEntry, SkillSummary, SkillSuggestion } from '@prism/contracts';
import type { SQLOutputValue } from 'node:sqlite';
import type { Database } from './sqlite.js';
import { activeConnections } from './agents.js';
import { writer } from './transaction.js';

// One immutable owner timeline. Only publish and rollback advance the release
// seen by clients. Reuse these invariants when validating old snapshots.
const invalidVersion = `
  SELECT 1 FROM skill_versions v LEFT JOIN skill_versions p
    ON p.library_id=v.library_id AND p.id=v.id AND p.version=v.version-1
  LEFT JOIN skill_versions original ON original.library_id=v.library_id AND original.id=v.id
    AND original.version=CASE WHEN v.action='disable' THEN v.version-1 ELSE v.rollback_from END
  WHERE (
    v.version<>coalesce(p.version,0)+1 OR
    v.release<>coalesce(p.release,0)+(v.action IN ('publish','rollback')) OR
    v.published_version IS NOT CASE WHEN v.action='draft' THEN p.published_version
      WHEN v.action='disable' THEN NULL ELSE v.version END OR
    (v.action='disable' AND p.published_version IS NULL) OR
    (v.action='rollback' AND original.action NOT IN ('publish','rollback')) OR
    (v.action IN ('disable','rollback') AND (
      v.name IS NOT original.name OR v.description IS NOT original.description OR v.body IS NOT original.body
      OR v.parent_id IS NOT original.parent_id OR v.template_id IS NOT original.template_id
    ))
  )`;

export function createSkillTables(db: Database) {
  db.exec(`
    CREATE TABLE skill_versions (
      library_id TEXT NOT NULL REFERENCES libraries(id),
      id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version>0),
      action TEXT NOT NULL CHECK (action IN ('draft','publish','rollback','disable')),
      release INTEGER NOT NULL CHECK (release>=0),
      published_version INTEGER,
      rollback_from INTEGER,
      updated_at INTEGER NOT NULL,
      name TEXT NOT NULL CHECK (length(name)>0),
      description TEXT NOT NULL CHECK (length(description)>0),
      body TEXT NOT NULL CHECK (length(body)>0),
      parent_id TEXT,
      template_id TEXT,
      -- A template ID refers to the template identity. Its first revision is permanent.
      template_origin INTEGER AS (CASE WHEN template_id IS NOT NULL THEN 1 END),
      grant_count INTEGER NOT NULL CHECK (CASE WHEN action IN ('publish','rollback') THEN grant_count>0 ELSE grant_count=0 END),
      CHECK ((action='rollback')=(rollback_from IS NOT NULL) AND (rollback_from IS NULL OR rollback_from<version)),
      PRIMARY KEY (library_id, id, version),
      FOREIGN KEY (library_id, id, published_version) REFERENCES skill_versions(library_id, id, version),
      FOREIGN KEY (library_id, id, rollback_from) REFERENCES skill_versions(library_id, id, version),
      FOREIGN KEY (library_id, parent_id) REFERENCES documents(library_id, id),
      FOREIGN KEY (library_id, template_id, template_origin) REFERENCES template_versions(library_id, id, version)
    ) STRICT;
    CREATE UNIQUE INDEX skill_releases ON skill_versions(library_id,id,release)
      WHERE action IN ('publish','rollback');
    CREATE TRIGGER skill_sequence AFTER INSERT ON skill_versions
      WHEN EXISTS (${invalidVersion} AND v.library_id=NEW.library_id AND v.id=NEW.id AND v.version=NEW.version)
      BEGIN SELECT RAISE(ABORT,'invalid skill version'); END;

    CREATE TABLE skill_grants (
      library_id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      agent_id TEXT NOT NULL,
      PRIMARY KEY (library_id, skill_id, version, agent_id),
      FOREIGN KEY (library_id, skill_id, version) REFERENCES skill_versions(library_id,id,version),
      FOREIGN KEY (library_id, agent_id) REFERENCES agent_connections(library_id,id)
    ) STRICT;
    CREATE INDEX skills_by_agent ON skill_grants(library_id,agent_id,skill_id,version);
    CREATE TRIGGER active_skill_grant BEFORE INSERT ON skill_grants
      WHEN NOT EXISTS (
        SELECT 1 FROM skill_versions v JOIN agent_connections a
          ON a.library_id=v.library_id AND a.id=NEW.agent_id AND a.revoked_at IS NULL
        WHERE v.library_id=NEW.library_id AND v.id=NEW.skill_id AND v.version=NEW.version
          AND v.action IN ('publish','rollback')
          AND v.version=(SELECT max(version) FROM skill_versions WHERE library_id=v.library_id AND id=v.id)
      ) BEGIN SELECT RAISE(ABORT,'invalid skill grant'); END;

    CREATE TABLE skill_suggestions (
      library_id TEXT NOT NULL,
      id TEXT NOT NULL,
      skill_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      agent_id TEXT NOT NULL,
      text TEXT NOT NULL CHECK(length(text)>0),
      created_at INTEGER NOT NULL,
      PRIMARY KEY (library_id, id),
      FOREIGN KEY (library_id, skill_id, version, agent_id)
        REFERENCES skill_grants(library_id, skill_id, version, agent_id)
    ) STRICT;
    CREATE INDEX suggestions_by_skill ON skill_suggestions(library_id,skill_id,created_at DESC,id);
    CREATE TRIGGER active_skill_suggestion BEFORE INSERT ON skill_suggestions
      WHEN NEW.version IS NOT (SELECT published_version FROM skill_versions
          WHERE library_id=NEW.library_id AND id=NEW.skill_id ORDER BY version DESC LIMIT 1)
        OR NOT EXISTS (SELECT 1 FROM agent_connections WHERE library_id=NEW.library_id
          AND id=NEW.agent_id AND access IN ('create','write') AND revoked_at IS NULL)
      BEGIN SELECT RAISE(ABORT,'invalid skill suggestion'); END;
  `);
  for (const table of ['skill_versions', 'skill_grants', 'skill_suggestions']) {
    db.exec(`
      CREATE TRIGGER immutable_${table} BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'immutable skill record'); END;
      CREATE TRIGGER retain_${table} BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'immutable skill record'); END;
    `);
  }
}

export function verifySkills(db: Database) {
  if (db.prepare(invalidVersion + ' LIMIT 1').get()) throw new Error('Invalid skill history.');
  if (db.prepare(`SELECT 1 FROM skill_versions v WHERE v.grant_count<>(
    SELECT count(*) FROM skill_grants g WHERE g.library_id=v.library_id AND g.skill_id=v.id AND g.version=v.version
  ) LIMIT 1`).get()) throw new Error('Invalid skill grants.');
  // Revocation must leave previous author attribution intact.
  if (db.prepare(`SELECT 1 FROM skill_suggestions s JOIN agent_connections a
    ON a.library_id=s.library_id AND a.id=s.agent_id WHERE a.access='read' LIMIT 1`).get()) {
    throw new Error('Invalid skill suggestions.');
  }
}

type Row = Record<string, SQLOutputValue>;
function summary(row: Row): SkillSummary {
  const { action } = row;
  if (action !== 'publish' && action !== 'draft' && action !== 'rollback' && action !== 'disable') {
    throw new Error('Invalid skill action.');
  }
  return {
    id: String(row.id), version: Number(row.version), name: String(row.name), description: String(row.description),
    action, release: Number(row.release), updatedAt: Number(row.updated_at),
    publishedVersion: row.published_version === null ? null : Number(row.published_version),
    ...(row.rollback_from !== null && { rollbackFrom: Number(row.rollback_from) }),
  };
}

export function skillStore(db: Database) {
  const columns = 'v.id,v.version,v.name,v.description,v.action,v.release,v.updated_at,v.published_version,v.rollback_from';
  const bySkill = 'FROM skill_versions latest WHERE latest.library_id=v.library_id AND latest.id=v.id ORDER BY version DESC LIMIT 1';
  const readers = `FROM skill_grants g JOIN ${activeConnections} a
    ON a.library_id=g.library_id AND a.id=g.agent_id`;
  const audience = `($agent IS NULL OR EXISTS (SELECT 1 ${readers}
    WHERE g.library_id=v.library_id AND g.skill_id=v.id AND g.version=v.version AND g.agent_id=$agent))`;
  const list = db.prepare(`SELECT ${columns} FROM skill_versions v
    WHERE v.library_id=$library AND ($after IS NULL OR v.id>$after) AND ${audience}
      AND v.version=(SELECT CASE WHEN $agent IS NULL THEN latest.version ELSE latest.published_version END ${bySkill})
    ORDER BY v.id LIMIT $limit`);
  const get = db.prepare(`SELECT v.* FROM skill_versions v WHERE v.library_id=$library AND v.id=$id
    AND v.version=coalesce($version,(SELECT latest.version ${bySkill}))`);
  const published = db.prepare(`SELECT v.* FROM skill_versions v WHERE v.library_id=$library AND v.id=$id
    AND v.version=(SELECT latest.published_version ${bySkill}) AND ${audience}`);
  const grants = db.prepare(`SELECT g.agent_id ${readers}
    WHERE g.library_id=? AND g.skill_id=? AND g.version=? ORDER BY g.agent_id`);
  const versions = db.prepare(`SELECT ${columns} FROM skill_versions v WHERE v.library_id=? AND v.id=? ORDER BY v.version DESC`);
  const insert = db.prepare(`INSERT INTO skill_versions
    (library_id,id,version,action,release,published_version,rollback_from,updated_at,name,description,body,parent_id,template_id,grant_count)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const allow = db.prepare('INSERT INTO skill_grants(library_id,skill_id,version,agent_id) VALUES(?,?,?,?)');
  const suggestions = db.prepare(`SELECT s.id,s.agent_id,a.name,v.release,s.text,s.created_at FROM skill_suggestions s
    JOIN agent_connections a ON a.library_id=s.library_id AND a.id=s.agent_id
    JOIN skill_versions v ON v.library_id=s.library_id AND v.id=s.skill_id AND v.version=s.version
    WHERE s.library_id=? AND s.skill_id=? ORDER BY s.created_at DESC,s.id`);
  const suggest = db.prepare(`INSERT INTO skill_suggestions(library_id,id,skill_id,version,agent_id,text,created_at)
    SELECT library_id,?,id,version,?,?,? FROM skill_versions
    WHERE library_id=? AND id=? AND release=? AND action IN ('publish','rollback')`);

  function entry(library: string, row: Row | undefined, owner: boolean): SkillEntry | undefined {
    if (!row) return undefined;
    const data = summary(row);
    return {
      ...data, body: String(row.body),
      ...(row.parent_id !== null && { parentId: String(row.parent_id) }),
      ...(row.template_id !== null && { templateId: String(row.template_id) }),
      agentIds: owner && data.publishedVersion
        ? grants.all(library, data.id, data.publishedVersion).map(g => String(g.agent_id)) : [],
    };
  }

  return {
    list(library: string, agent: string | null, after: string | null, limit: number) {
      return list.all({ library, agent, after, limit }).map(summary);
    },
    get(library: string, id: string, version?: number) {
      return entry(library, get.get({ library, id, version: version ?? null }), true);
    },
    published(library: string, id: string, agent: string | null) {
      return entry(library, published.get({ library, id, agent }), agent === null);
    },
    versions(library: string, id: string) {
      return versions.all(library, id).map(summary);
    },
    save(library: string, value: SkillEntry) {
      const persist = () => {
        const { id, version, action, release, publishedVersion, rollbackFrom, updatedAt,
          name, description, body, parentId, templateId, agentIds } = value;
        insert.run(library, id, version, action, release, publishedVersion, rollbackFrom ?? null, updatedAt,
          name, description, body, parentId ?? null, templateId ?? null, agentIds.length);
        for (const agent of agentIds) allow.run(library, id, version, agent);
      };
      if (db.isTransaction) persist();
      else writer(db)(persist);
    },
    suggestions(library: string, id: string): SkillSuggestion[] {
      return suggestions.all(library, id).map(row => ({
        id: String(row.id), agentId: String(row.agent_id), agentName: String(row.name), release: Number(row.release),
        text: String(row.text), createdAt: Number(row.created_at),
      }));
    },
    suggest(library: string, id: string, release: number, agent: string,
        proposal: { id: string; text: string; createdAt: number }) {
      if (!suggest.run(proposal.id, agent, proposal.text, proposal.createdAt, library, id, release).changes) {
        throw new Error('Unknown skill release.');
      }
    },
  };
}
