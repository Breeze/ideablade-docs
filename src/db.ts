import pg from 'pg';
import pgvector from 'pgvector';
import { config } from './config.ts';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: Number(process.env.DATABASE_POOL_SIZE ?? 10) });

/** Vectors travel as text ('[1,2,3]'), so no type has to be registered on each connection. */
export const toSql = (vector: number[]): string => pgvector.toSql(vector) as string;
export const fromSql = (text: string): number[] => pgvector.fromSql(text) as number[];

/**
 * Pages are crawled once. Every chunker stores its own chunks of them, so that chunkers can be
 * compared on the same pages. Vectors are cached by text, so a text two chunkers share, or that
 * didn't change, is embedded once.
 */
const schema = `
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS pages (
  path text PRIMARY KEY,
  url text NOT NULL,
  title text NOT NULL,
  section text NOT NULL,
  markdown text NOT NULL,
  sections jsonb NOT NULL,
  crawled_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chunks (
  id bigserial PRIMARY KEY,
  chunker text NOT NULL,
  path text NOT NULL REFERENCES pages ON DELETE CASCADE,
  ordinal int NOT NULL,
  heading_path text NOT NULL,
  anchor text,
  content text NOT NULL,
  embedding vector(${config.embeddingDimensions}) NOT NULL,
  -- Punctuation becomes spaces, so that EntityManager.saveChanges() matches both names.
  search tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', regexp_replace(heading_path, '[[:punct:]]', ' ', 'g')), 'A') ||
    setweight(to_tsvector('english', regexp_replace(content, '[[:punct:]]', ' ', 'g')), 'B')
  ) STORED
);
CREATE INDEX IF NOT EXISTS chunks_chunker ON chunks (chunker, path, ordinal);
CREATE INDEX IF NOT EXISTS chunks_search ON chunks USING gin (search);

CREATE TABLE IF NOT EXISTS embeddings (
  text_hash text NOT NULL,
  model text NOT NULL,
  embedding vector(${config.embeddingDimensions}) NOT NULL,
  PRIMARY KEY (text_hash, model)
);
`;

let ready: Promise<void> | undefined;

export function ensureSchema(): Promise<void> {
  ready ??= pool.query(schema).then(() => undefined);
  return ready;
}
