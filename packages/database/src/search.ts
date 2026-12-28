import { filterDocumentTargets, type PageMetadata, type SourceContent } from '@prism/contracts';
import type { Database } from './sqlite.js';
import { activeConnections } from './agents.js';
import { pageMetadata } from './templates.js';

type Kind = 'document' | 'source';
type Candidate = { kind: Kind; id: string };

// One ASCII token per Unicode code point keeps punctuation and one-character
// queries searchable. The reserved separator cannot occur in a user phrase.
function encode(normalized: string, limit?: number) {
  const parts: string[] = [];
  for (const char of normalized) {
    parts.push('x' + char.codePointAt(0)!.toString(16));
    if (parts.length === limit) break;
  }
  return parts.join(' ');
}

function tokens(text: string, limit?: number) {
  return encode(text.normalize('NFKC').toLowerCase(), limit);
}

export function searchPhrase(text: string) {
  return '"' + tokens(text) + '"';
}

function fields(values: string[]) {
  return values.map(value => tokens(filterDocumentTargets(value))).join(' z ');
}

function metadata({ tags = [], properties = [] }: PageMetadata) {
  return fields([...tags, ...properties.flatMap(item => [item.name, item.state === 'value' ? item.value : item.state])]);
}

function sourceBody(value: SourceContent) {
  return fields([value.title, value.author, value.url, value.published, value.text]);
}

export function createSearchTables(db: Database) {
  db.exec(`
    CREATE TABLE search_rows (
      seq INTEGER PRIMARY KEY,
      library_id TEXT NOT NULL REFERENCES libraries(id),
      kind TEXT NOT NULL CHECK (kind IN ('document','source')),
      target_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version > 0),
      body TEXT NOT NULL,
      fields TEXT NOT NULL,
      UNIQUE(library_id, kind, target_id)
    ) STRICT;
    CREATE VIRTUAL TABLE search_fts USING fts5(
      body, fields, tokenize='ascii', content='search_rows', content_rowid='seq'
    );
    CREATE TRIGGER search_added AFTER INSERT ON search_rows BEGIN
      INSERT INTO search_fts(rowid, body, fields) VALUES (NEW.seq, NEW.body, NEW.fields);
    END;
    CREATE TRIGGER search_changed AFTER UPDATE OF body, fields ON search_rows
      WHEN NEW.body<>OLD.body OR NEW.fields<>OLD.fields BEGIN
        INSERT INTO search_fts(search_fts,rowid,body,fields) VALUES ('delete',OLD.seq,OLD.body,OLD.fields);
        INSERT INTO search_fts(rowid,body,fields) VALUES (NEW.seq,NEW.body,NEW.fields);
      END;
    CREATE TRIGGER search_removed AFTER DELETE ON search_rows BEGIN
      INSERT INTO search_fts(search_fts,rowid,body,fields) VALUES ('delete',OLD.seq,OLD.body,OLD.fields);
    END;

    CREATE TABLE embedding_cache (
      library_id TEXT NOT NULL REFERENCES libraries(id),
      model TEXT NOT NULL CHECK (length(model)>0),
      digest TEXT NOT NULL CHECK (length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
      vector TEXT NOT NULL CHECK (json_valid(vector) AND json_type(vector)='array'
        AND json_array_length(vector) BETWEEN 1 AND 4096),
      PRIMARY KEY (library_id, model, digest)
    ) STRICT;
  `);
  const writer = searchWriter(db);
  for (const row of heads(db)) writer.put(row);
}

type Projection = Candidate & { library: string; version: number; body: string; fields: string };

// Trash retains the current head for restoration. Online candidates are always
// restricted to live_documents, even when the supplied list predates a removal.
function* heads(db: Database): Generator<Projection> {
  const documents = db.prepare(`SELECT d.library_id, d.id, r.version, r.title, r.markdown,
      m.tags, m.properties, m.template_id, m.template_version
    FROM documents d JOIN revisions r
      ON r.library_id=d.library_id AND r.document_id=d.id AND r.version=d.current_version
    LEFT JOIN revision_metadata m
      ON m.library_id=r.library_id AND m.document_id=r.document_id AND m.version=r.version`);
  for (const row of documents.iterate()) {
    yield {
      library: String(row.library_id), kind: 'document', id: String(row.id), version: Number(row.version),
      body: fields([String(row.title), String(row.markdown)]), fields: metadata(pageMetadata(row)),
    };
  }
  const sources = db.prepare(`SELECT s.library_id, s.id, p.version, p.title, p.author, p.url, p.published, p.text
    FROM sources s JOIN source_snapshots p
      ON p.library_id=s.library_id AND p.source_id=s.id AND p.version=s.current_version`);
  for (const row of sources.iterate()) {
    yield {
      library: String(row.library_id), kind: 'source', id: String(row.id), version: Number(row.version),
      body: sourceBody({ title: String(row.title), author: String(row.author), url: String(row.url),
        published: String(row.published), text: String(row.text) }), fields: '',
    };
  }
}

export function searchWriter(db: Database) {
  const upsert = db.prepare(`INSERT INTO search_rows(library_id,kind,target_id,version,body,fields)
    VALUES ($library,$kind,$id,$version,$body,$fields)
    ON CONFLICT(library_id,kind,target_id) DO UPDATE SET
      version=excluded.version, body=excluded.body, fields=excluded.fields`);
  const setFields = db.prepare(`UPDATE search_rows SET fields=$fields
    WHERE library_id=$library AND kind='document' AND target_id=$id AND version=$version AND fields<>$fields`);
  function put(row: Projection) {
    upsert.run(row);
  }
  return {
    put,
    document(library: string, page: PageMetadata & { id: string; version: number; title: string; markdown: string }) {
      put({ library, kind: 'document', id: page.id, version: page.version,
        body: fields([page.title, page.markdown]), fields: metadata(page) });
    },
    metadata(library: string, id: string, version: number, value: PageMetadata) {
      setFields.run({ library, id, version, fields: metadata(value) });
    },
    source(library: string, page: SourceContent & { id: string; version: number }) {
      put({ library, kind: 'source', id: page.id, version: page.version, body: sourceBody(page), fields: '' });
    },
  };
}

function validVector(value: unknown): value is number[] {
  if (!Array.isArray(value) || !value.length || value.length > 4096) return false;
  for (const item of value) if (typeof item !== 'number' || !Number.isFinite(item)) return false;
  return true;
}

export function verifySearch(db: Database) {
  const get = db.prepare('SELECT version,body,fields FROM search_rows WHERE library_id=? AND kind=? AND target_id=?');
  let count = 0;
  for (const expected of heads(db)) {
    const row = get.get(expected.library, expected.kind, expected.id);
    if (!row || row.version !== expected.version || row.body !== expected.body || row.fields !== expected.fields) {
      throw new Error('Search index does not match the current content.');
    }
    count++;
  }
  if (db.prepare('SELECT count(*) AS n FROM search_rows').get()?.n !== count) throw new Error('Unexpected search rows.');
  // rank=1 also compares every posting with the external-content table.
  db.exec("INSERT INTO search_fts(search_fts,rank) VALUES ('integrity-check',1)");
  for (const row of db.prepare('SELECT vector FROM embedding_cache').iterate()) {
    if (!validVector(JSON.parse(String(row.vector)))) throw new Error('Invalid embedding cache.');
  }
}

export function searchIndex(db: Database) {
  const sources = db.prepare('SELECT id FROM sources WHERE library_id=? ORDER BY id');
  // Read the connection's grants directly instead of probing them for every private source.
  const grantedSources = db.prepare(`SELECT p.source_id AS id FROM source_permissions p
    CROSS JOIN sources s ON s.library_id=p.library_id AND s.id=p.source_id
    WHERE p.library_id=$library AND p.agent_id=$agent
      AND EXISTS (SELECT 1 FROM ${activeConnections} WHERE library_id=$library AND id=$agent)
    ORDER BY p.source_id`);
  // Only the owner can pass null for an entire kind. json_each(NULL) contributes
  // no rows, so the all-live branches never overlap the explicit ID lists.
  const allowed = `WITH allowed AS MATERIALIZED (
    SELECT 'document' AS kind,d.id,d.current_version AS version FROM json_each($documents) input
      CROSS JOIN live_documents d ON d.library_id=$library AND d.id=input.value
    UNION
    SELECT 'source',s.id,s.current_version FROM json_each($sources) input
      CROSS JOIN sources s ON s.library_id=$library AND s.id=input.value
    UNION ALL
    SELECT 'document',d.id,d.current_version FROM live_documents d WHERE $documents IS NULL AND d.library_id=$library
    UNION ALL
    SELECT 'source',s.id,s.current_version FROM sources s WHERE $sources IS NULL AND s.library_id=$library
  )`;
  const all = db.prepare(allowed + ' SELECT kind,id FROM allowed ORDER BY kind,id');
  // Filter only the live, caller-selected heads. Unlabelled revisions have no metadata row.
  const labels = db.prepare(`SELECT d.id, m.tags, m.properties, m.template_id, m.template_version
    FROM json_each($documents) input
    CROSS JOIN live_documents d ON d.library_id=$library AND d.id=input.value
    CROSS JOIN revision_metadata m ON m.library_id=d.library_id AND m.document_id=d.id AND m.version=d.current_version`);
  // Stream only the fields needed for scoring, without joining authors or confirmations.
  const bodies = db.prepare(`SELECT d.id,d.parent_id,r.title,r.version,r.markdown,m.tags,m.properties,m.template_id,m.template_version
    FROM json_each($documents) input
    CROSS JOIN live_documents d ON d.library_id=$library AND d.id=input.value
    CROSS JOIN revisions r ON r.library_id=d.library_id AND r.document_id=d.id AND r.version=d.current_version
    LEFT JOIN revision_metadata m ON m.library_id=d.library_id AND m.document_id=d.id AND m.version=d.current_version`);
  const spans = db.prepare(`SELECT anchor_id, start_offset, end_offset FROM revision_anchors r
    WHERE library_id=? AND document_id=? AND version=? AND kind='paragraph'
      AND NOT EXISTS (SELECT 1 FROM trash_members t WHERE t.library_id=r.library_id AND t.document_id=r.document_id)
    ORDER BY start_offset`);
  // A whole-kind owner scope needs no list of all live heads. Intersect FTS5
  // rowids with this library, the selected IDs and current versions by key.
  // No text, ranks or limits before that intersection.
  const ownerMatches = db.prepare(`SELECT i.kind,i.target_id AS id FROM search_fts
    CROSS JOIN search_rows i ON i.seq=search_fts.rowid AND i.library_id=$library
    WHERE search_fts MATCH $phrase AND (
      (i.kind='document' AND ($documents IS NULL OR i.target_id IN (SELECT value FROM json_each($documents)))
        AND EXISTS (SELECT 1 FROM live_documents d
          WHERE d.library_id=$library AND d.id=i.target_id AND d.current_version=i.version))
      OR (i.kind='source' AND ($sources IS NULL OR i.target_id IN (SELECT value FROM json_each($sources)))
        AND EXISTS (SELECT 1 FROM sources s
          WHERE s.library_id=$library AND s.id=i.target_id AND s.current_version=i.version))
    ) ORDER BY i.kind,i.target_id`);
  // For explicit grants keep each FTS scan inside authorized rowids. Subtracting
  // the zero-based position gives a constant only within a consecutive run.
  const grantedMatches = db.prepare(allowed + `, visible AS MATERIALIZED (
    SELECT a.kind,a.id,i.seq FROM allowed a
    CROSS JOIN search_rows i ON i.library_id=$library AND i.kind=a.kind AND i.target_id=a.id AND i.version=a.version
  ), numbered AS (
    SELECT seq, seq - (row_number() OVER (ORDER BY seq) - 1) AS run FROM visible
  ), ranges AS (
    SELECT min(seq) AS lo, max(seq) AS hi FROM numbered GROUP BY run
  )
    SELECT v.kind,v.id FROM ranges
    CROSS JOIN search_fts ON search_fts.rowid BETWEEN ranges.lo AND ranges.hi
    CROSS JOIN visible v ON v.seq=search_fts.rowid
    WHERE search_fts MATCH $phrase ORDER BY v.kind,v.id`);
  const lookup = db.prepare('SELECT vector FROM embedding_cache WHERE library_id=? AND model=? AND digest=?');
  const insert = db.prepare(`INSERT INTO embedding_cache(library_id,model,digest,vector) VALUES (?,?,?,?)
    ON CONFLICT(library_id,model,digest) DO NOTHING`);
  return {
    sourceIds(library: string, agentId: string | null) {
      const rows = agentId === null ? sources.all(library) : grantedSources.all({ library, agent: agentId });
      return rows.map(row => String(row.id));
    },
    *metadata(library: string, documents: string[]) {
      for (const row of labels.iterate({ library, documents: JSON.stringify(documents) })) {
        yield { id: String(row.id), ...pageMetadata(row) };
      }
    },
    *bodies(library: string, documents: string[]) {
      for (const row of bodies.iterate({ library, documents: JSON.stringify(documents) })) {
        yield {
          id: String(row.id), parentId: row.parent_id === null ? null : String(row.parent_id),
          version: Number(row.version), title: String(row.title), markdown: String(row.markdown), ...pageMetadata(row),
        };
      }
    },
    paragraphs(library: string, id: string, version: number) {
      return spans.all(library, id, version).map(row => ({
        id: String(row.anchor_id), start: Number(row.start_offset), end: Number(row.end_offset),
      }));
    },
    candidates(library: string, documentIds: string[] | null, sourceIds: string[] | null,
        terms: string[] | { normalized: string[]; alternatives?: string[][] },
        fieldTerms: string[] = []): Candidate[] {
      const ids = { library, documents: documentIds === null ? null : JSON.stringify(documentIds),
        sources: sourceIds === null ? null : JSON.stringify(sourceIds) };
      const matching = documentIds === null || sourceIds === null ? ownerMatches : grantedMatches;
      // Core splits words after folding the query. Applying NFKC again can
      // combine marks with newly lowercased letters, unlike the indexed text.
      const phrases = new Set(Array.isArray(terms)
        ? terms.map(term => term.trim()).filter(Boolean).map(searchPhrase)
        : terms.normalized.filter(Boolean).map(term => '"' + encode(term) + '"'));
      if (!Array.isArray(terms)) for (const clause of terms.alternatives ?? []) {
        // FTS only supplies candidates. Keep OR within a group and apply the
        // same visibility, head and metadata restrictions as literal lookup.
        const any = clause.filter(Boolean).map(term => '"' + encode(term) + '"');
        if (!any.length) return [];
        phrases.add('(' + any.join(' OR ') + ')');
      }
      // A required metadata value must contain this prefix. Bound the FTS work
      // after folding the entire value, then let core verify exact field equality.
      for (const term of fieldTerms) {
        if (term) phrases.add('fields : "' + tokens(term, 64) + '"');
      }
      const rows = phrases.size ? matching.all({ ...ids, phrase: [...phrases].join(' AND ') })
        : all.all(ids);
      return rows.map(row => ({ kind: row.kind === 'source' ? 'source' : 'document', id: String(row.id) }));
    },
    vector(library: string, model: string, digest: string): number[] | undefined {
      const row = lookup.get(library, model, digest);
      if (!row) return undefined;
      const vector: unknown = JSON.parse(String(row.vector));
      return validVector(vector) ? vector : undefined;
    },
    remember(library: string, model: string, digest: string, vector: number[]) {
      if (!model.trim() || !/^[0-9a-f]{64}$/.test(digest) || !validVector(vector)) {
        throw new Error('Invalid embedding vector.');
      }
      insert.run(library, model, digest, JSON.stringify(vector));
    },
  };
}
