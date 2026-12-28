import type { Proposal, RevisionSummary } from '@prism/contracts';
import type { SQLOutputValue } from 'node:sqlite';
import type { Database } from './sqlite.js';

type Row = Record<string, SQLOutputValue>;

export function createReviewTables(db: Database) {
  db.exec(`
    ALTER TABLE agent_connections ADD COLUMN suggest_only INTEGER NOT NULL DEFAULT 0
      CHECK (suggest_only=0 OR (suggest_only=1 AND access='read' AND oauth_client_id IS NULL));

    CREATE TABLE revision_confirmations (
      library_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      confirmed_at INTEGER NOT NULL CHECK (confirmed_at BETWEEN 0 AND 9007199254740991),
      PRIMARY KEY (library_id, document_id, version),
      FOREIGN KEY (library_id, document_id, version) REFERENCES revisions(library_id, document_id, version)
    ) STRICT;
    CREATE TRIGGER confirm_delivery AFTER INSERT ON revision_confirmations BEGIN
      UPDATE delivery_state SET generation=generation+1 WHERE slot=1;
    END;
    CREATE TABLE review_proposals (
      library_id TEXT NOT NULL,
      id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      base_version INTEGER NOT NULL,
      agent_id TEXT NOT NULL,
      created_at INTEGER NOT NULL CHECK (created_at BETWEEN 0 AND 9007199254740991),
      kind TEXT NOT NULL CHECK (kind IN ('child','paragraph')),
      title TEXT,
      anchor_id TEXT,
      original TEXT,
      markdown TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
      decided_at INTEGER CHECK (decided_at BETWEEN 0 AND 9007199254740991),
      result_id TEXT,
      result_version INTEGER,
      PRIMARY KEY (library_id, id),
      UNIQUE (library_id, result_id, result_version),
      CHECK ((kind='child' AND title IS NOT NULL AND length(title)>0 AND anchor_id IS NULL AND original IS NULL)
        OR (kind='paragraph' AND title IS NULL AND anchor_id IS NOT NULL AND original IS NOT NULL)),
      CHECK ((status='pending')=(decided_at IS NULL)),
      CHECK ((status='accepted')=(result_id IS NOT NULL) AND (status='accepted')=(result_version IS NOT NULL)),
      CHECK (status<>'accepted' OR (kind='child' AND result_id<>document_id AND result_version=1)
        OR (kind='paragraph' AND result_id=document_id AND result_version=base_version+1)),
      FOREIGN KEY (library_id, agent_id) REFERENCES agent_connections(library_id, id),
      FOREIGN KEY (library_id, document_id, base_version) REFERENCES revisions(library_id, document_id, version),
      FOREIGN KEY (library_id, document_id, base_version, anchor_id)
        REFERENCES revision_anchors(library_id, document_id, version, anchor_id),
      FOREIGN KEY (library_id, result_id, result_version) REFERENCES revisions(library_id, document_id, version)
    ) STRICT;
    CREATE INDEX proposals_by_status ON review_proposals(library_id, status, created_at DESC, id DESC);
    CREATE INDEX revisions_by_time ON revisions(library_id, updated_at DESC, document_id DESC, version DESC);
  `);
}

// Source offsets are UTF-16 code units. SQLite substr() would split the wrong
// paragraph when the source contains characters outside the BMP.
const proposalContent = `SELECT p.*, a.suggest_only, r.markdown AS source, r.title AS source_title,
    h.kind AS anchor_kind, h.start_offset, h.end_offset,
    v.agent_id AS result_agent, v.title AS result_title, v.markdown AS result_markdown
  FROM review_proposals p JOIN agent_connections a ON a.library_id=p.library_id AND a.id=p.agent_id
  JOIN revisions r ON r.library_id=p.library_id AND r.document_id=p.document_id AND r.version=p.base_version
  LEFT JOIN revision_anchors h ON h.library_id=p.library_id AND h.document_id=p.document_id
    AND h.version=p.base_version AND h.anchor_id=p.anchor_id
  LEFT JOIN revisions v ON v.library_id=p.library_id AND v.document_id=p.result_id AND v.version=p.result_version`;

function checkContent(row: Row) {
  let title = row.title;
  let markdown = String(row.markdown);
  if (row.kind === 'paragraph') {
    const source = String(row.source);
    const start = Number(row.start_offset);
    const end = Number(row.end_offset);
    if (row.anchor_kind !== 'paragraph' || source.slice(start, end) !== row.original) {
      throw new Error('Invalid proposal paragraph.');
    }
    title = row.source_title;
    markdown = source.slice(0, start) + markdown + source.slice(end);
  }
  if (row.suggest_only !== 1 || (row.status === 'accepted' &&
      (row.result_agent !== row.agent_id || row.result_title !== title || row.result_markdown !== markdown))) {
    throw new Error('Invalid proposal history.');
  }
}

export function verifyReviews(db: Database) {
  if (db.prepare(`SELECT 1 FROM revision_confirmations c LEFT JOIN revisions r
    ON r.library_id=c.library_id AND r.document_id=c.document_id AND r.version=c.version
    WHERE r.version IS NULL LIMIT 1`).get()) throw new Error('Invalid confirmation history.');
  for (const row of db.prepare(proposalContent).iterate()) checkContent(row);
  if (db.prepare(`SELECT 1 FROM revisions r JOIN agent_connections a
    ON a.library_id=r.library_id AND a.id=r.agent_id AND a.suggest_only=1
    WHERE NOT EXISTS (SELECT 1 FROM review_proposals p WHERE p.library_id=r.library_id
      AND p.result_id=r.document_id AND p.result_version=r.version) LIMIT 1`).get()) {
    throw new Error('Unapproved suggestion revision.');
  }
}

function proposal(row: Row): Proposal {
  const status = row.status;
  if (status !== 'pending' && status !== 'accepted' && status !== 'rejected') throw new Error('Invalid status.');
  return {
    id: String(row.id), documentId: String(row.document_id), baseVersion: Number(row.base_version),
    agentId: String(row.agent_id), agentName: String(row.agent_name), createdAt: Number(row.created_at),
    markdown: String(row.markdown), status,
    ...(row.kind === 'child' ? { kind: 'child' as const, title: String(row.title) }
      : { kind: 'paragraph' as const, anchorId: String(row.anchor_id), before: String(row.original) }),
    ...(row.decided_at !== null && { decidedAt: Number(row.decided_at) }),
    ...(status === 'accepted' && { result: { documentId: String(row.result_id), version: Number(row.result_version) } }),
  };
}

export function revisionAuthor(row: Row) {
  return {
    authorId: String(row.agent_id ?? row.author_id),
    ...(row.agent_id !== null && { agentName: String(row.agent_name) }),
    ...(row.confirmed_at !== null && { confirmedAt: Number(row.confirmed_at) }),
  };
}

function summary(row: Row): RevisionSummary {
  return {
    version: Number(row.version), title: String(row.title), updatedAt: Number(row.updated_at), ...revisionAuthor(row),
    ...(row.source_version !== null && { restoredFrom: Number(row.source_version) }),
    ...(row.reason && { restoreReason: String(row.reason) }),
  };
}

function cursor(value: string) {
  try {
    const data: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (Array.isArray(data) && data.length === 3 && Number.isSafeInteger(data[0])
        && typeof data[1] === 'string' && Number.isSafeInteger(data[2])) {
      return { time: Number(data[0]), id: data[1], version: Number(data[2]) };
    }
  } catch { /* A malformed cursor cannot select a page. */ }
}

export function reviewStore(db: Database) {
  const active = db.prepare(`SELECT 1 FROM agent_connections
    WHERE library_id=? AND id=? AND suggest_only=1 AND revoked_at IS NULL`);
  const insert = db.prepare(`INSERT INTO review_proposals
    (library_id,id,document_id,base_version,agent_id,created_at,kind,title,anchor_id,original,markdown)
    SELECT library_id,?,id,current_version,?,?,?,?,?,?,? FROM live_documents
    WHERE library_id=? AND id=? AND current_version=?`);
  const select = `SELECT p.*, a.name AS agent_name FROM review_proposals p
    JOIN agent_connections a ON a.library_id=p.library_id AND a.id=p.agent_id WHERE p.library_id=$library`;
  const lookup = db.prepare(select + ' AND p.id=$id');
  const listing = db.prepare(select + ` AND p.status=$status
    AND ($after IS NULL OR (p.created_at,p.id)<(SELECT created_at,id FROM review_proposals
      WHERE library_id=$library AND id=$after))
    ORDER BY p.created_at DESC,p.id DESC LIMIT $limit`);
  const decide = db.prepare(`UPDATE review_proposals SET status=$status, decided_at=$at,
      result_id=$result, result_version=$version
    WHERE library_id=$library AND id=$id AND status='pending' AND ($status='rejected' OR (
      EXISTS (SELECT 1 FROM agent_connections WHERE library_id=$library AND id=review_proposals.agent_id
        AND revoked_at IS NULL AND suggest_only=1)
      AND EXISTS (SELECT 1 FROM live_documents d WHERE d.library_id=$library AND d.id=review_proposals.document_id
        AND d.current_version=review_proposals.base_version+(review_proposals.kind='paragraph'))
      AND EXISTS (SELECT 1 FROM live_documents d WHERE d.library_id=$library AND d.id=$result
        AND d.current_version=$version AND (review_proposals.kind='paragraph' OR d.parent_id=review_proposals.document_id))
    ))`);
  const content = db.prepare(proposalContent + ' WHERE p.library_id=? AND p.id=?');
  const confirm = db.prepare(`INSERT INTO revision_confirmations(library_id,document_id,version,confirmed_at)
    SELECT library_id,id,current_version,? FROM live_documents WHERE library_id=? AND id=? AND current_version=?
    ON CONFLICT DO NOTHING`);
  const confirmation = db.prepare(`SELECT confirmed_at FROM revision_confirmations
    WHERE library_id=? AND document_id=? AND version=?`);
  const authors = db.prepare('SELECT id,name FROM agent_connections WHERE library_id=? ORDER BY name,id');
  const revisions = `SELECT r.document_id, d.parent_id, d.current_version, r.version, r.title, r.updated_at,
      r.author_id, r.agent_id, a.name AS agent_name, s.source_version, s.reason, c.confirmed_at, a.suggest_only
    FROM revisions r JOIN live_documents d ON d.library_id=r.library_id AND d.id=r.document_id
    LEFT JOIN agent_connections a ON a.library_id=r.library_id AND a.id=r.agent_id
    LEFT JOIN revision_restores s ON s.library_id=r.library_id AND s.document_id=r.document_id AND s.version=r.version
    LEFT JOIN revision_confirmations c ON c.library_id=r.library_id AND c.document_id=r.document_id AND c.version=r.version
    WHERE r.library_id=$library`;
  const history = db.prepare(revisions + ` AND d.id=$id AND r.version<=coalesce($before-1, d.current_version)
    ORDER BY r.version DESC LIMIT $limit`);
  // Drive each recursive step from its parent so children(library_id,parent_id,seq)
  // can perform a range lookup. Reject unrelated revision IDs before joining heads.
  const branch = `branch(id) AS (
      SELECT id FROM live_documents WHERE library_id=$library AND id=$root
      UNION
      SELECT d.id FROM branch b CROSS JOIN live_documents d ON d.library_id=$library AND d.parent_id=b.id
    ),`;
  // For a leaf with at most one maximum-sized history page, materialize its
  // own revisions. The time index can otherwise visit the whole library to
  // prove that a short result has no next page.
  const shortLeaf = db.prepare(`SELECT 1 FROM live_documents d
    WHERE d.library_id=? AND d.id=? AND d.current_version<=100
    AND NOT EXISTS (SELECT 1 FROM live_documents c WHERE c.library_id=d.library_id AND c.parent_id=d.id)`);
  const changeQuery = (leaf: boolean) => db.prepare(`WITH RECURSIVE ${leaf ? '' : branch}
    visible AS ${leaf ? '' : 'NOT'} MATERIALIZED (
      ${revisions}
      AND ($latest=0 OR r.version=d.current_version)
      AND ($author IS NULL OR coalesce(r.agent_id,r.author_id)=$author)
      AND ${leaf ? 'r.document_id=$root' : '($root IS NULL OR r.document_id IN (SELECT id FROM branch))'}
    )
    SELECT * FROM visible WHERE ($time IS NULL OR (
      (updated_at,document_id,version)<($time,$id,$version) AND
      EXISTS (SELECT 1 FROM visible WHERE updated_at=$time AND document_id=$id AND version=$version)))
      AND updated_at<=coalesce($time,9223372036854775807)
    ORDER BY updated_at DESC,document_id DESC,version DESC LIMIT $limit`);
  const changes = changeQuery(false);
  const leafChanges = changeQuery(true);
  return {
    save(library: string, item: Proposal) {
      if (item.status !== 'pending' || item.result || item.decidedAt !== undefined
          || !active.get(library, item.agentId)) throw new Error('Invalid suggestion.');
      if (!insert.run(item.id, item.agentId, item.createdAt, item.kind, item.kind === 'child' ? item.title : null,
        item.kind === 'paragraph' ? item.anchorId : null, item.kind === 'paragraph' ? item.before : null,
        item.markdown, library, item.documentId, item.baseVersion).changes) throw new Error('Invalid proposal target.');
      checkContent(content.get(library, item.id)!);
    },
    get(library: string, id: string) {
      const row = lookup.get({ library, id });
      return row && proposal(row);
    },
    list(library: string, status: Proposal['status'], after: string | null, limit: number) {
      return listing.all({ library, status, after, limit }).map(proposal);
    },
    decide(library: string, id: string, status: 'accepted' | 'rejected', at: number, result?: Proposal['result']) {
      if (!decide.run({ library, id, status, at, result: result?.documentId ?? null, version: result?.version ?? null }).changes) {
        throw new Error('Invalid proposal decision.');
      }
      if (status === 'accepted') checkContent(content.get(library, id)!);
    },
    active(library: string, agent: string) {
      return Boolean(active.get(library, agent));
    },
    confirm(library: string, id: string, version: number, at: number) {
      confirm.run(at, library, id, version);
      const row = confirmation.get(library, id, version);
      if (!row) throw new Error('Invalid confirmation target.');
      return Number(row.confirmed_at);
    },
    history(library: string, id: string, before: number | null, limit: number) {
      return history.all({ library, id, before, limit }).map(summary);
    },
    changes(library: string, root: string | null, author: string | null, latest: boolean, after: string | null, limit: number) {
      const key = after === null ? { time: null, id: null, version: null } : cursor(after);
      if (!key) return [];
      const query = root !== null && shortLeaf.get(library, root) ? leafChanges : changes;
      return query.all({ library, root, author, latest: Number(latest), ...key, limit }).map(row => ({
        ...summary(row), documentId: String(row.document_id), parentId: row.parent_id === null ? null : String(row.parent_id),
        currentVersion: Number(row.current_version),
        cursor: Buffer.from(JSON.stringify([row.updated_at, row.document_id, row.version])).toString('base64url'),
        ...(row.suggest_only === 1 && { suggested: true as const }),
      }));
    },
    authors(library: string) {
      return authors.all(library).map(row => ({ id: String(row.id), name: String(row.name) }));
    },
  };
}
