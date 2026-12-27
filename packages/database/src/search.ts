import { filterDocumentTargets, type PageMetadata, type SourceContent } from '@prism/contracts';
import type { Database } from './sqlite.js';
import { activeConnections } from './agents.js';
import { pageMetadata } from './templates.js';

type Kind = 'document' | 'source';
type Candidate = { kind: Kind; id: string };

// One ASCII token per Unicode code point keeps punctuation and one-character
// queries searchable. The reserved separator cannot occur in a user phrase.
function tokens(text: string) {
  return Array.from(text.normalize('NFKC').toLowerCase(), char => 'x' + char.codePointAt(0)!.toString(16)).join(' ');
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
  const sources = db.prepare(`SELECT s.id FROM sources s WHERE s.library_id=$library
    AND ($agent IS NULL OR EXISTS (
      SELECT 1 FROM source_permissions p JOIN ${activeConnections} a ON a.library_id=p.library_id AND a.id=p.agent_id
      WHERE p.library_id=s.library_id AND p.source_id=s.id AND p.agent_id=$agent
    )) ORDER BY s.id`);
  const allowed = `WITH allowed AS MATERIALIZED (
    SELECT 'document' AS kind,d.id,d.current_version AS version FROM json_each($documents) input
      CROSS JOIN live_documents d ON d.library_id=$library AND d.id=input.value
    UNION
    SELECT 'source',s.id,s.current_version FROM json_each($sources) input
      CROSS JOIN sources s ON s.library_id=$library AND s.id=input.value
  )`;
  const all = db.prepare(allowed + ' SELECT kind,id FROM allowed ORDER BY kind,id');
  // Preserve join order: the granted IDs constrain each FTS rowid lookup. Never
  // use cross-library BM25 statistics, offsets, counts or a pre-authorization LIMIT.
  const matching = db.prepare(allowed + ` SELECT a.kind,a.id FROM allowed a
    CROSS JOIN search_rows i ON i.library_id=$library AND i.kind=a.kind AND i.target_id=a.id AND i.version=a.version
    CROSS JOIN search_fts ON search_fts.rowid=i.seq WHERE search_fts MATCH $phrase ORDER BY a.kind,a.id`);
  const lookup = db.prepare('SELECT vector FROM embedding_cache WHERE library_id=? AND model=? AND digest=?');
  const insert = db.prepare(`INSERT INTO embedding_cache(library_id,model,digest,vector) VALUES (?,?,?,?)
    ON CONFLICT(library_id,model,digest) DO NOTHING`);
  return {
    sourceIds(library: string, agentId: string | null) {
      return sources.all({ library, agent: agentId }).map(row => String(row.id));
    },
    candidates(library: string, documentIds: string[], sourceIds: string[], terms: string[]): Candidate[] {
      const ids = { library, documents: JSON.stringify(documentIds), sources: JSON.stringify(sourceIds) };
      const phrases = new Set(terms.map(term => term.trim()).filter(Boolean).map(searchPhrase));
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
