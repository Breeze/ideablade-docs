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

  // 2: more than one source, each crawled, ingested and scheduled on its own. A store from before
  // gets a source for the Breeze 3 site its pages came from.
  `
  CREATE TABLE sources (
    id serial PRIMARY KEY,
    -- What assistants pass as source, so unique without regard to case.
    name text NOT NULL,
    -- Where the crawl starts. kind says how: a VitePress site, or Markdown files on GitHub.
    url text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('site', 'github')),
    -- Told to assistants with the name: what the library is, and what to keep in mind.
    description text,
    -- Hours between automatic updates; null turns them off.
    update_every_hours int,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX sources_name ON sources (lower(name));

  INSERT INTO sources (name, url, kind, description, update_every_hours)
  SELECT 'Breeze 3', 'https://breeze.github.io/breeze-client-v3/', 'site',
    'Breeze 3 (the npm package breeze-client, version 3), a data management library for JavaScript and '
      || 'TypeScript clients: the guides and the complete API reference. Breeze 3 differs from Breeze 2.x '
      || 'and 1.x, so check these docs rather than relying on what you remember.',
    update_every_hours
  FROM ingestion_settings
  WHERE EXISTS (SELECT 1 FROM doc_pages) OR EXISTS (SELECT 1 FROM ingestion_runs);

  ALTER TABLE doc_pages ADD COLUMN source_id int REFERENCES sources ON DELETE CASCADE;
  UPDATE doc_pages SET source_id = (SELECT min(id) FROM sources);
  ALTER TABLE doc_pages ALTER COLUMN source_id SET NOT NULL;
  ALTER TABLE doc_pages DROP CONSTRAINT doc_pages_path_key;
  CREATE UNIQUE INDEX doc_pages_source_path ON doc_pages (source_id, path);

  ALTER TABLE ingestion_runs ADD COLUMN source_id int REFERENCES sources ON DELETE CASCADE;
  UPDATE ingestion_runs SET source_id = (SELECT min(id) FROM sources);
  ALTER TABLE ingestion_runs ALTER COLUMN source_id SET NOT NULL;
  CREATE INDEX ingestion_runs_source ON ingestion_runs (source_id, id);

  DROP TABLE ingestion_settings;
  `,

  // 3: a GitHub source can include its repository's code. A code file is a page whose markdown is
  // the file as it is; search_docs leaves code out, and search_code searches only code.
  `
  ALTER TABLE sources ADD COLUMN include_code boolean NOT NULL DEFAULT false;
  ALTER TABLE doc_pages ADD COLUMN is_code boolean NOT NULL DEFAULT false;
  `,
];

/** Brings the database up to date. True if it was new: no migration had been applied yet. */
export async function migrate(): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    // One server at a time: a second waits here instead of applying the same migration.
    await client.query('SELECT pg_advisory_lock(5280)');
    const { rows } = await client.query<{ version: number }>('SELECT coalesce(max(version), 0) AS version FROM schema_migrations');
    const created = rows[0]!.version === 0;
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
    return created;
  } finally {
    await client.query('SELECT pg_advisory_unlock(5280)').catch(() => {});
    client.release();
  }
}
