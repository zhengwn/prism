import { isDeepStrictEqual } from 'node:util';
import { analyzeMarkdown, indexMarkdown, type IndexedAnchor, type MarkdownLink } from '@prism/markdown';
import type { Database } from './sqlite.js';
import { searchPhrase } from './search.js';

// Stream revision keys in dependency order, including versions no longer at the head.
function* revisions(db: Database) {
  const rows = db.prepare(`SELECT r.library_id, r.document_id, r.version, h.source_version
    FROM revisions r LEFT JOIN revision_restores h
      ON h.library_id=r.library_id AND h.document_id=r.document_id AND h.version=r.version
    ORDER BY r.library_id, r.document_id, r.version`);
  for (const row of rows.iterate()) {
    yield {
      library: String(row.library_id), id: String(row.document_id), version: Number(row.version),
      sourceVersion: row.source_version === null ? undefined : Number(row.source_version),
    };
  }
}

export function createReferenceTables(db: Database) {
  db.exec(`
    CREATE TABLE revision_anchors (
      library_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
      end_offset INTEGER NOT NULL CHECK (end_offset > start_offset),
      anchor_id TEXT NOT NULL CHECK (length(anchor_id) BETWEEN 1 AND 128),
      kind TEXT NOT NULL CHECK (kind IN ('section','paragraph')),
      depth INTEGER NOT NULL CHECK (
        (kind='section' AND depth BETWEEN 1 AND 6) OR (kind='paragraph' AND depth=0)
      ),
      label TEXT NOT NULL,
      PRIMARY KEY (library_id, document_id, version, start_offset),
      UNIQUE (library_id, document_id, version, anchor_id),
      FOREIGN KEY (library_id, document_id, version) REFERENCES revisions(library_id, document_id, version)
    ) STRICT;

    -- Only the source must exist. A destination may be missing or refer to an older revision.
    CREATE TABLE revision_links (
      library_id TEXT NOT NULL,
      document_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      start_offset INTEGER NOT NULL CHECK (start_offset >= 0),
      end_offset INTEGER NOT NULL CHECK (end_offset > start_offset),
      target_id TEXT NOT NULL CHECK (length(target_id) BETWEEN 1 AND 128),
      target_version INTEGER CHECK (target_version > 0),
      target_anchor_id TEXT CHECK (length(target_anchor_id) BETWEEN 1 AND 128),
      PRIMARY KEY (library_id, document_id, version, start_offset),
      FOREIGN KEY (library_id, document_id, version) REFERENCES revisions(library_id, document_id, version)
    ) STRICT;
    CREATE INDEX revision_backlinks ON revision_links(library_id, target_id, document_id, version);
  `);
  const index = indexer(db);
  for (const { library, id, version, sourceVersion } of revisions(db)) {
    index(library, id, version, sourceVersion);
  }
}

function referenceReader(db: Database, online = false) {
  // Verification, migration and restore use the full history. Online reads hide
  // the source and its removed targets without rewriting the original Markdown.
  const sourceFilter = online ? `AND NOT EXISTS (SELECT 1 FROM trash_members t
    WHERE t.library_id=r.library_id AND t.document_id=r.document_id)` : '';
  const targetFilter = online ? `AND NOT EXISTS (SELECT 1 FROM trash_members t
    WHERE t.library_id=r.library_id AND t.document_id=r.target_id)` : '';
  const markdown = db.prepare('SELECT markdown FROM revisions WHERE library_id=? AND document_id=? AND version=?');
  const listAnchors = db.prepare(`SELECT anchor_id, kind, depth, label, start_offset, end_offset FROM revision_anchors r
    WHERE library_id=? AND document_id=? AND version=? ${sourceFilter} ORDER BY start_offset`);
  const listLinks = db.prepare(`SELECT target_id, target_version, target_anchor_id, start_offset, end_offset FROM revision_links r
    WHERE library_id=? AND document_id=? AND version=? ${sourceFilter} ${targetFilter} ORDER BY start_offset`);

  function source(library: string, id: string, version: number) {
    const row = markdown.get(library, id, version);
    if (!row) throw new Error('Missing Markdown revision.');
    return String(row.markdown);
  }
  function anchors(library: string, id: string, version: number): IndexedAnchor[] {
    return listAnchors.all(library, id, version).map(row => {
      if (row.kind !== 'section' && row.kind !== 'paragraph') throw new Error('Invalid Markdown anchor.');
      return {
        id: String(row.anchor_id), kind: row.kind, depth: Number(row.depth), label: String(row.label),
        start: Number(row.start_offset), end: Number(row.end_offset),
      };
    });
  }
  function links(library: string, id: string, version: number): MarkdownLink[] {
    return listLinks.all(library, id, version).map(row => ({
      documentId: String(row.target_id), start: Number(row.start_offset), end: Number(row.end_offset),
      ...(row.target_version !== null && { version: Number(row.target_version) }),
      ...(row.target_anchor_id !== null && { anchorId: String(row.target_anchor_id) }),
    }));
  }
  function expected(library: string, id: string, version: number, sourceVersion?: number) {
    const text = source(library, id, version);
    if (sourceVersion !== undefined) {
      // A restore reuses the original stable IDs, even for anchors deleted in the intervening versions.
      if (sourceVersion >= version || source(library, id, sourceVersion) !== text) {
        throw new Error('Invalid Markdown restore source.');
      }
      return { anchors: anchors(library, id, sourceVersion), links: links(library, id, sourceVersion) };
    }
    return indexMarkdown(text, version, version === 1 ? undefined : {
      source: source(library, id, version - 1), anchors: anchors(library, id, version - 1),
    });
  }
  return { anchors, links, expected };
}

export function verifyReferences(db: Database) {
  const { anchors, links, expected } = referenceReader(db);
  for (const { library, id, version, sourceVersion } of revisions(db)) {
    const index = expected(library, id, version, sourceVersion);
    if (!isDeepStrictEqual(index.anchors, anchors(library, id, version))
        || !isDeepStrictEqual(index.links, links(library, id, version))) {
      throw new Error('Markdown reference index does not match its revision.');
    }
  }
}

function indexer(db: Database) {
  const { expected } = referenceReader(db);
  const addAnchor = db.prepare(`INSERT INTO revision_anchors
    (library_id, document_id, version, start_offset, end_offset, anchor_id, kind, depth, label)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const addLink = db.prepare(`INSERT INTO revision_links
    (library_id, document_id, version, start_offset, end_offset, target_id, target_version, target_anchor_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  return function indexRevision(library: string, id: string, version: number, sourceVersion?: number) {
    const index = expected(library, id, version, sourceVersion);
    for (const anchor of index.anchors) {
      addAnchor.run(library, id, version, anchor.start, anchor.end, anchor.id, anchor.kind, anchor.depth, anchor.label);
    }
    for (const link of index.links) {
      addLink.run(library, id, version, link.start, link.end, link.documentId, link.version ?? null, link.anchorId ?? null);
    }
  };
}

export function referenceStore(db: Database) {
  const { anchors, links } = referenceReader(db, true);
  // Absolute destinations depend on the current deployment. Supplement the
  // immutable hash-link index without rewriting Markdown or old backup indexes.
  const absolute = db.prepare(`SELECT r.markdown FROM live_documents d JOIN revisions r
    ON r.library_id=d.library_id AND r.document_id=d.id AND r.version=$version
    WHERE d.library_id=$library AND d.id=$id AND instr(r.markdown,$needle)>0`);
  // Route IDs are masked in FTS. Narrow to visible documents containing the
  // literal origin before loading any Markdown, then check the actual AST.
  // Materialize permitted IDs so FTS can match the fixed origin once instead
  // of repeating the phrase lookup for every live document in the library.
  const citing = db.prepare(`WITH visible AS MATERIALIZED (
      SELECT d.id, d.seq, d.current_version, i.seq AS posting
      FROM live_documents d
      CROSS JOIN search_rows i ON i.library_id=d.library_id AND i.kind='document'
        AND i.target_id=d.id AND i.version=d.current_version
      WHERE d.library_id=$library AND ($allowed IS NULL OR d.id IN (SELECT value FROM json_each($allowed)))
        AND EXISTS (SELECT 1 FROM live_documents WHERE library_id=$library AND id=$id)
    )
    SELECT d.id, d.seq, r.title, r.version, r.markdown
    FROM search_fts CROSS JOIN visible d ON d.posting=search_fts.rowid
    CROSS JOIN revisions r
      ON r.library_id=$library AND r.document_id=d.id AND r.version=d.current_version
    WHERE search_fts MATCH $phrase AND instr(r.markdown,$needle)>0`);
  const target = db.prepare(`SELECT r.title, r.version, a.label FROM live_documents d
    JOIN revisions r ON r.library_id=d.library_id AND r.document_id=d.id AND r.version=coalesce($version, d.current_version)
    LEFT JOIN revision_anchors a ON a.library_id=r.library_id AND a.document_id=r.document_id
      AND a.version=r.version AND a.anchor_id=$anchorId
    WHERE d.library_id=$library AND d.id=$id`);
  // Filter source IDs and group repeated occurrences before fetching any titles.
  const incoming = db.prepare(`WITH visible AS (
      SELECT d.id, d.seq, d.current_version, l.target_version, l.target_anchor_id, min(l.start_offset) AS first_offset
      FROM revision_links l JOIN live_documents d
        ON d.library_id=l.library_id AND d.id=l.document_id AND d.current_version=l.version
      WHERE l.library_id=$library AND l.target_id=$id
        AND EXISTS (SELECT 1 FROM live_documents WHERE library_id=$library AND id=$id)
        AND ($allowed IS NULL OR d.id IN (SELECT value FROM json_each($allowed)))
      GROUP BY d.id, l.target_version, l.target_anchor_id
    )
    SELECT v.id, v.seq, v.first_offset, r.title, r.version, v.target_version, v.target_anchor_id FROM visible v
    CROSS JOIN revisions r ON r.library_id=$library AND r.document_id=v.id AND r.version=v.current_version
    ORDER BY v.seq, v.first_offset`);
  return {
    anchors,
    links(library: string, id: string, version: number, origin?: string) {
      const row = origin && absolute.get({ library, id, version, needle: origin + '/#doc/' });
      if (!row) return links(library, id, version);
      return analyzeMarkdown(String(row.markdown), origin).links;
    },
    index: indexer(db),
    target(library: string, id: string, version?: number, anchorId?: string) {
      const row = target.get({ library, id, version: version ?? null, anchorId: anchorId ?? null });
      return row && {
        title: String(row.title), revision: Number(row.version),
        ...(row.label !== null && { anchorLabel: String(row.label) }),
      };
    },
    backlinks(library: string, id: string, allowed: string[] | null, origin?: string) {
      const params = { library, id, allowed: allowed === null ? null : JSON.stringify(allowed) };
      const rows = incoming.all(params);
      if (origin) {
        const phrase = 'body : ' + searchPhrase(origin + '/');
        for (const row of citing.iterate({ ...params, phrase, needle: origin + '/#doc/' + id })) {
          for (const link of analyzeMarkdown(String(row.markdown), origin).links) {
            if (link.documentId === id) rows.push({
              id: row.id!, seq: row.seq!, title: row.title!, version: row.version!, first_offset: link.start,
              target_version: link.version ?? null, target_anchor_id: link.anchorId ?? null,
            });
          }
        }
        rows.sort((a, b) => Number(a.seq) - Number(b.seq) || Number(a.first_offset) - Number(b.first_offset));
      }
      const seen = new Set<string>();
      return rows.filter(row => {
        const key = JSON.stringify([row.id, row.target_version, row.target_anchor_id]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }).map(row => ({
        documentId: String(row.id), title: String(row.title), revision: Number(row.version),
        ...(row.target_version !== null && { version: Number(row.target_version) }),
        ...(row.target_anchor_id !== null && { anchorId: String(row.target_anchor_id) }),
      }));
    },
  };
}
