import { ensureSchema, fromSql, pool, toSql } from './db.ts';
import type { Page } from './site/extract.ts';
import type { Chunk } from './chunkers/types.ts';

/** Replaces all pages. Their chunks go with them, so every chunker has to index again. */
export async function savePages(pages: Page[]): Promise<void> {
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM pages');
    for (const p of pages)
      await client.query(
        'INSERT INTO pages (path, url, title, section, markdown, sections) VALUES ($1, $2, $3, $4, $5, $6)',
        [p.path, p.url, p.title, p.section, p.markdown, JSON.stringify(p.sections)],
      );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function loadPages(): Promise<Page[]> {
  await ensureSchema();
  const { rows } = await pool.query('SELECT path, url, title, section, markdown, sections FROM pages ORDER BY path');
  return rows as Page[];
}

export type StoredChunk = Chunk & { path: string; ordinal: number; embedding: number[] };

/** Replaces the chunks of one chunker. */
export async function saveChunks(chunker: string, chunks: StoredChunk[]): Promise<void> {
  await ensureSchema();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM chunks WHERE chunker = $1', [chunker]);
    for (const c of chunks)
      await client.query(
        `INSERT INTO chunks (chunker, path, ordinal, heading_path, anchor, content, embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [chunker, c.path, c.ordinal, c.headingPath, c.anchor, c.content, toSql(c.embedding)],
      );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function cachedEmbeddings(model: string, hashes: string[]): Promise<Map<string, number[]>> {
  await ensureSchema();
  const { rows } = await pool.query(
    'SELECT text_hash, embedding::text FROM embeddings WHERE model = $1 AND text_hash = ANY($2)',
    [model, hashes],
  );
  return new Map(rows.map((r) => [r.text_hash as string, fromSql(r.embedding)]));
}

export async function cacheEmbeddings(model: string, entries: [hash: string, vector: number[]][]): Promise<void> {
  for (const [hash, vector] of entries)
    await pool.query(
      'INSERT INTO embeddings (text_hash, model, embedding) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [hash, model, toSql(vector)],
    );
}

export type Hit = {
  id: number;
  path: string;
  url: string;
  title: string;
  headingPath: string;
  anchor: string | null;
  content: string;
  score: number;
};

const hitColumns = `c.id::int AS id, c.path, p.url, p.title, c.heading_path AS "headingPath", c.anchor, c.content`;

/** The chunks closest in meaning, by cosine distance. An exact scan: there are only a few thousand. */
export async function searchVectors(chunker: string, vector: number[], k: number): Promise<Hit[]> {
  const { rows } = await pool.query(
    `SELECT ${hitColumns}, 1 - (c.embedding <=> $2) AS score
     FROM chunks c JOIN pages p USING (path)
     WHERE c.chunker = $1 ORDER BY c.embedding <=> $2 LIMIT $3`,
    [chunker, toSql(vector), k],
  );
  return rows;
}

/**
 * Full-text search where any word may match, ranked by ts_rank. Requiring every word would often
 * find nothing for a question.
 */
export async function searchKeywords(chunker: string, query: string, k: number): Promise<Hit[]> {
  const { rows } = await pool.query(
    `WITH q AS (
       SELECT to_tsquery('simple', array_to_string(
         tsvector_to_array(to_tsvector('english', regexp_replace($2, '[[:punct:]]', ' ', 'g'))), ' | ')) AS query
     )
     SELECT ${hitColumns}, ts_rank(c.search, q.query) AS score
     FROM chunks c JOIN pages p USING (path), q
     WHERE c.chunker = $1 AND numnode(q.query) > 0 AND c.search @@ q.query
     ORDER BY score DESC, c.id LIMIT $3`,
    [chunker, query, k],
  );
  return rows;
}

export async function chunkCounts(): Promise<{ chunker: string; chunks: number; avgLength: number }[]> {
  await ensureSchema();
  const { rows } = await pool.query(
    `SELECT chunker, count(*)::int AS chunks, avg(length(content))::int AS "avgLength" FROM chunks GROUP BY chunker ORDER BY chunker`,
  );
  return rows;
}
