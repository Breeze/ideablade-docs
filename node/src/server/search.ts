// Hybrid search, then reranking. Vectors find passages that mean the same as the question;
// full-text search finds exact API names, which vectors often miss. Reciprocal rank fusion merges
// the two by rank, since their scores can't be compared. A reranker (Claude Haiku by default) then
// reads the best candidates together with the question and puts them in order.
//
// Each part that isn't available is left out, and the result says so: no Ollama means keywords
// only, no reranker means the fused order.

import { chunkText } from '../chunkers/types.ts';
import { config } from '../config.ts';
import { pool, toSql } from '../db.ts';
import { score } from '../rerank.ts';
import { EmbeddingError, embedQuery, modelId } from './embeddings.ts';
import { settings } from './settings.ts';

export const maxLimit = 20;
const maxQueryLength = 1000;
const rankConstant = 60;

export type SearchHit = {
  source: string;
  title: string;
  headingPath: string;
  path: string;
  /** With the heading's anchor, when the chunk has one. */
  url: string;
  content: string;
  /** Place in the vector results, from 1; null if it wasn't among them. */
  vectorRank: number | null;
  /** Place in the keyword results, likewise. */
  keywordRank: number | null;
};

export type SearchResult = { hits: SearchHit[]; warning: string | null };

/** Where to search: one source, or all; one section of the paths, or all; docs, or code files. */
export type Scope = { sourceId: number | null; section: string | null; code: boolean };

export async function searchDocs(query: string, scope: Scope, limit: number): Promise<SearchResult> {
  query = query.slice(0, maxQueryLength);
  limit = Math.min(Math.max(Math.trunc(limit) || 1, 1), maxLimit);
  scope = { sourceId: scope.sourceId ?? null, section: scope.section || null, code: scope.code };
  const warnings: string[] = [];

  const [byVector, byKeyword] = await Promise.all([
    vectorSearch(query, scope).catch((error: unknown) => {
      if (!(error instanceof EmbeddingError)) throw error;
      console.warn(`Searching by keyword only: ${error.message}`);
      warnings.push('Semantic search is unavailable, so these results match keywords only.');
      return [];
    }),
    keywordSearch(query, scope),
  ]);

  const rank = (ids: number[], id: number) => (ids.indexOf(id) + 1 || null);
  const fusion = (r: number | null) => (r ? 1 / (rankConstant + r) : 0);
  let ranked = [...new Set([...byVector, ...byKeyword])]
    .map((id) => ({ id, vectorRank: rank(byVector, id), keywordRank: rank(byKeyword, id) }))
    .sort((a, b) => fusion(b.vectorRank) + fusion(b.keywordRank) - (fusion(a.vectorRank) + fusion(a.keywordRank)));

  const reranker = settings.reranker;
  const candidates = ranked.slice(0, reranker ? Math.max(limit, config.rerankCandidates) : limit);
  const found = await details(candidates.map((r) => r.id));
  // An update can replace a chunk between the queries; leave out one that is gone.
  ranked = candidates.filter((r) => found.has(r.id));

  if (reranker && ranked.length > 1) {
    try {
      const scores = await score(reranker, query, ranked.map((r) => chunkText(found.get(r.id)!)));
      ranked = ranked.map((r, i) => ({ ...r, score: scores[i]! })).sort((a, b) => b.score - a.score);
    } catch (error) {
      console.warn(`Not reranked: ${error instanceof Error ? error.message : error}`);
      warnings.push('Reranking is unavailable, so these results are in plain search order.');
    }
  }

  const hits = ranked.slice(0, limit).map((r) => {
    const chunk = found.get(r.id)!;
    return {
      source: chunk.source,
      title: chunk.title,
      headingPath: chunk.headingPath,
      path: chunk.path,
      url: chunk.anchor ? `${chunk.url}#${chunk.anchor}` : chunk.url,
      content: chunk.content,
      vectorRank: r.vectorRank,
      keywordRank: r.keywordRank,
    };
  });
  return { hits, warning: warnings.join(' ') || null };
}

/** The closest chunks by cosine distance. An exact scan: there are only a few thousand. */
async function vectorSearch(query: string, scope: Scope): Promise<number[]> {
  const vector = await embedQuery(query);
  const { rows } = await pool.query(
    `SELECT c.id FROM doc_chunks c JOIN doc_pages p ON p.id = c.page_id
     WHERE c.embedding_model = $1 AND ($3::text IS NULL OR p.section = $3) AND ($4::int IS NULL OR p.source_id = $4)
       AND p.is_code = $6
     ORDER BY c.embedding <=> $2 LIMIT $5`,
    [modelId, toSql(vector), scope.section, scope.sourceId, config.candidates, scope.code],
  );
  return rows.map((r) => r.id as number);
}

/**
 * Full-text search where any word may match, ranked by ts_rank: requiring every word of a
 * question finds nothing. The words come from PostgreSQL's own parser, so they are safe in a tsquery.
 */
async function keywordSearch(query: string, scope: Scope): Promise<number[]> {
  const { rows } = await pool.query(
    `WITH q AS (
       SELECT to_tsquery('simple', array_to_string(
         tsvector_to_array(to_tsvector('english', regexp_replace($1, '[[:punct:]]', ' ', 'g'))), ' | ')) AS query
     )
     SELECT c.id FROM doc_chunks c JOIN doc_pages p ON p.id = c.page_id, q
     WHERE numnode(q.query) > 0 AND c.search @@ q.query AND ($2::text IS NULL OR p.section = $2)
       AND ($3::int IS NULL OR p.source_id = $3) AND p.is_code = $5
     ORDER BY ts_rank(c.search, q.query) DESC, c.id LIMIT $4`,
    [query, scope.section, scope.sourceId, config.candidates, scope.code],
  );
  return rows.map((r) => r.id as number);
}

type Details = { source: string; title: string; headingPath: string; path: string; url: string; anchor: string | null; content: string };

async function details(ids: number[]): Promise<Map<number, Details>> {
  const { rows } = await pool.query(
    `SELECT c.id, s.name AS source, p.title, c.heading_path AS "headingPath", p.path, p.url, c.anchor, c.content
     FROM doc_chunks c JOIN doc_pages p ON p.id = c.page_id JOIN sources s ON s.id = p.source_id
     WHERE c.id = ANY($1)`,
    [ids],
  );
  return new Map(rows.map((r) => [r.id as number, r as Details]));
}
