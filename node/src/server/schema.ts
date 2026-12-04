// The server's tables, in the same database as the retrieval experiments (whose tables are pages,
// chunks and embeddings). Migrations run in order at startup, each once, inside a transaction.
// Never edit one that has run: add another.

import { pool } from '../db.ts';
import { config } from '../config.ts';

const migrations: string[] = [
  // 1: the store, ingestion, users, and what the OAuth server keeps.
  `
  CREATE EXTENSION IF NOT EXISTS vector;

  CREATE TABLE doc_pages (
    id serial PRIMARY KEY,
    -- Relative to the site's base URL, such as guide/querying. The home page is ''.
    path text NOT NULL UNIQUE,
    url text NOT NULL,
    title text NOT NULL,
    -- The first part of the path: guide, query, metadata, server, api, or home.
    section text NOT NULL,
    markdown text NOT NULL,
    -- Changes when the page, the conversion or the chunker changes.
    content_hash text NOT NULL,
    updated_at timestamptz NOT NULL
  );

  CREATE TABLE doc_chunks (
    id serial PRIMARY KEY,
    page_id int NOT NULL REFERENCES doc_pages ON DELETE CASCADE,
    ordinal int NOT NULL,
    heading_path text NOT NULL,
    anchor text,
    content text NOT NULL,
    -- Of exactly the text that was embedded, so an unchanged chunk isn't embedded again.
    content_hash text NOT NULL,
    -- Provider, model and size. Vectors from different models can't be compared.
    embedding_model text NOT NULL,
    embedding vector(${config.embeddingDimensions}) NOT NULL,
    -- Punctuation becomes spaces, so that EntityManager.saveChanges() matches both names.
    search tsvector GENERATED ALWAYS AS (
      setweight(to_tsvector('english', regexp_replace(heading_path, '[[:punct:]]', ' ', 'g')), 'A') ||
      setweight(to_tsvector('english', regexp_replace(content, '[[:punct:]]', ' ', 'g')), 'B')
    ) STORED
  );
  CREATE INDEX doc_chunks_page ON doc_chunks (page_id, ordinal);
  CREATE INDEX doc_chunks_hash ON doc_chunks (embedding_model, content_hash);
  CREATE INDEX doc_chunks_search ON doc_chunks USING gin (search);

  CREATE TABLE ingestion_runs (
    id serial PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('Check', 'Update', 'Rebuild')),
    status text NOT NULL CHECK (status IN ('Queued', 'Running', 'Succeeded', 'Failed', 'Canceled')),
    -- A user's email, or "schedule".
    started_by text NOT NULL,
    -- An admin has confirmed that many pages really are gone.
    allow_large_removal boolean NOT NULL DEFAULT false,
    -- The run stopped because it would have removed too many pages.
    requires_removal_approval boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    finished_at timestamptz,
    stage text,
    pages_crawled int NOT NULL DEFAULT 0,
    pages_added int NOT NULL DEFAULT 0,
    pages_changed int NOT NULL DEFAULT 0,
    pages_removed int NOT NULL DEFAULT 0,
    chunks_embedded int NOT NULL DEFAULT 0,
    chunks_reused int NOT NULL DEFAULT 0,
    changes jsonb NOT NULL DEFAULT '[]',
    error text
  );

  CREATE TABLE ingestion_settings (
    id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
    -- Hours between automatic updates; null turns them off.
    update_every_hours int
  );
  INSERT INTO ingestion_settings DEFAULT VALUES;

  CREATE TABLE users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text NOT NULL,
    password_hash text NOT NULL,
    is_admin boolean NOT NULL DEFAULT false,
    failed_sign_ins int NOT NULL DEFAULT 0,
    locked_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX users_email ON users (lower(email));

  -- Everything oidc-provider stores: sessions, interactions, codes, tokens, grants, registered
  -- clients. account_id lets a user's tokens and sessions be ended together.
  CREATE TABLE oidc_payloads (
    id text NOT NULL,
    type text NOT NULL,
    payload jsonb NOT NULL,
    grant_id text,
    uid text,
    account_id text,
    expires_at timestamptz,
    consumed_at timestamptz,
    PRIMARY KEY (id, type)
  );
  CREATE INDEX oidc_payloads_grant ON oidc_payloads (grant_id);
  CREATE INDEX oidc_payloads_uid ON oidc_payloads (uid);
  CREATE INDEX oidc_payloads_account ON oidc_payloads (account_id);

  -- Keys made at the first start and kept: new keys would sign everyone out.
  CREATE TABLE server_keys (
    name text PRIMARY KEY,
    value jsonb NOT NULL
  );
  `,
];

export async function migrate(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    // One server at a time: a second waits here instead of applying the same migration.
    await client.query('SELECT pg_advisory_lock(5280)');
    const { rows } = await client.query<{ version: number }>('SELECT coalesce(max(version), 0) AS version FROM schema_migrations');
    for (let version = rows[0]!.version + 1; version <= migrations.length; version++) {
      await client.query('BEGIN');
      try {
        await client.query(migrations[version - 1]!);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [version]);
        await client.query('COMMIT');
        console.log(`Applied database migration ${version}.`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(5280)').catch(() => {});
    client.release();
  }
}
