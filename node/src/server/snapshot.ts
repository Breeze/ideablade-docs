// A snapshot of the store: every source's pages and chunks with their embeddings, so that a new
// installation can search at once instead of embedding everything first (hours on a CPU).
//
// It holds only documentation: never users, keys, OAuth data or ingestion history. The file is
// gzipped JSON lines: a header, then one line per page with its chunks. Vectors are base64 of
// their float32 values, as pgvector stores them, so they come back exactly.
//
// A new database loads it on the first start, into the sources of sources.json with the same name
// and URL: the file in node/snapshot if there is one, otherwise the one published as an asset of
// this repository's store-snapshot release (STORE_SNAPSHOT_URL). Ingestion then treats the pages as its own: the next update embeds only the chunks
// that changed since the snapshot was made, and re-splits pages if the chunker or the pipeline
// changed. Snapshot vectors from another embedding model are never loaded.

import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { fromSql, pool, toSql } from '../db.ts';
import { modelId } from './embeddings.ts';
import { settings } from './settings.ts';

export const snapshotFile = path.resolve(import.meta.dirname, '..', '..', 'snapshot', 'store.jsonl.gz');

const format = 'ideablade-docs-store';
const formatVersion = 1;

type Header = {
  format: typeof format;
  version: number;
  createdAt: string;
  embeddingModel: string;
  sources: { name: string; url: string; pages: number; chunks: number }[];
};

type SnapshotChunk = { headingPath: string; anchor: string | null; content: string; contentHash: string; embedding: string };

type SnapshotPage = {
  source: string;
  path: string;
  url: string;
  title: string;
  section: string;
  markdown: string;
  contentHash: string;
  isCode: boolean;
  updatedAt: string;
  chunks: SnapshotChunk[];
};

const encodeVector = (text: string) => Buffer.from(new Float32Array(fromSql(text)).buffer).toString('base64');

function decodeVector(base64: string): string {
  const bytes = Buffer.from(base64, 'base64');
  const floats = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  return toSql(Array.from(floats));
}

export type ExportResult = { sources: number; pages: number; chunks: number; bytes: number };

/**
 * Writes every source's pages and chunks to the snapshot file. Fails if the store has vectors of
 * more than one model, or none of the current one: a snapshot is for one model.
 */
export async function exportSnapshot(file = snapshotFile): Promise<ExportResult> {
  const { rows: models } = await pool.query<{ model: string }>('SELECT DISTINCT embedding_model AS model FROM doc_chunks');
  if (models.length !== 1 || models[0]!.model !== modelId)
    throw new Error(
      `The store has vectors of ${models.map((m) => m.model).join(', ') || 'no model'}; a snapshot needs all of them ` +
        `from ${modelId}. Update or rebuild the sources first.`,
    );

  const { rows: sources } = await pool.query<{ id: number; name: string; url: string; pages: number; chunks: number }>(
    `SELECT s.id, s.name, s.url,
       (SELECT count(*) FROM doc_pages p WHERE p.source_id = s.id)::int AS pages,
       (SELECT count(*) FROM doc_chunks c JOIN doc_pages p ON p.id = c.page_id WHERE p.source_id = s.id)::int AS chunks
     FROM sources s ORDER BY s.id`,
  );
  const withPages = sources.filter((s) => s.pages > 0);
  const header: Header = {
    format,
    version: formatVersion,
    createdAt: new Date().toISOString(),
    embeddingModel: modelId,
    sources: withPages.map(({ name, url, pages, chunks }) => ({ name, url, pages, chunks })),
  };

  async function* lines() {
    yield `${JSON.stringify(header)}\n`;
    for (const source of withPages) {
      const { rows: pages } = await pool.query(
        `SELECT id, path, url, title, section, markdown, content_hash AS "contentHash", is_code AS "isCode",
           updated_at AS "updatedAt"
         FROM doc_pages WHERE source_id = $1 ORDER BY path`,
        [source.id],
      );
      for (const { id, updatedAt, ...page } of pages) {
        const { rows: chunks } = await pool.query(
          `SELECT heading_path AS "headingPath", anchor, content, content_hash AS "contentHash", embedding::text AS embedding
           FROM doc_chunks WHERE page_id = $1 ORDER BY ordinal`,
          [id],
        );
        const line: SnapshotPage = {
          source: source.name,
          ...page,
          updatedAt: (updatedAt as Date).toISOString(),
          chunks: chunks.map((c) => ({ ...c, embedding: encodeVector(c.embedding) })),
        };
        yield `${JSON.stringify(line)}\n`;
      }
    }
  }

  // Written next to the file and renamed, so a failed export leaves the old snapshot as it was.
  const partial = `${file}.partial`;
  const output = createWriteStream(partial);
  await pipeline(Readable.from(lines()), createGzip({ level: 9 }), output);
  await rename(partial, file);
  return {
    sources: withPages.length,
    pages: withPages.reduce((n, s) => n + s.pages, 0),
    chunks: withPages.reduce((n, s) => n + s.chunks, 0),
    bytes: output.bytesWritten,
  };
}

export type LoadResult = {
  createdAt: string;
  loaded: { name: string; pages: number; chunks: number }[];
  /** Snapshot sources left out, with the reason. */
  skipped: { name: string; reason: string }[];
};

/**
 * Loads the snapshot into the sources that have the same name and URL and no pages yet, each in
 * one transaction, with a run for each (By: snapshot), so the admin client shows where the pages
 * came from. The snapshot's own history is never copied. Undefined if there is no snapshot file.
 */
export async function loadSnapshot(file = snapshotFile): Promise<LoadResult | undefined> {
  try {
    await access(file);
  } catch {
    return undefined;
  }
  const input = createReadStream(file).pipe(createGunzip());
  const lines = createInterface({ input, crlfDelay: Infinity })[Symbol.asyncIterator]();
  try {
    const first = await lines.next();
    const header = (first.done ? undefined : JSON.parse(first.value)) as Header | undefined;
    if (header?.format !== format) throw new Error(`${file} is not a snapshot of the store.`);
    if (header.version !== formatVersion)
      throw new Error(`${file} is a snapshot of version ${header.version}; this server reads version ${formatVersion}.`);

    const result: LoadResult = { createdAt: header.createdAt, loaded: [], skipped: [] };
    if (header.embeddingModel !== modelId) {
      for (const s of header.sources)
        result.skipped.push({ name: s.name, reason: `its vectors are from ${header.embeddingModel}, not ${modelId}` });
      return result;
    }

    // Snapshot source name -> the store's source id, for the ones to load.
    const targets = new Map<string, number>();
    for (const s of header.sources) {
      const { rows } = await pool.query<{ id: number; url: string; pages: number }>(
        `SELECT id, url, (SELECT count(*) FROM doc_pages p WHERE p.source_id = s.id)::int AS pages
         FROM sources s WHERE lower(name) = lower($1)`,
        [s.name],
      );
      const target = rows[0];
      if (!target) result.skipped.push({ name: s.name, reason: 'there is no source of that name' });
      else if (target.url !== s.url) result.skipped.push({ name: s.name, reason: `the source's URL is not ${s.url}` });
      else if (target.pages > 0) result.skipped.push({ name: s.name, reason: 'the source has pages already' });
      else targets.set(s.name, target.id);
    }

    // Pages come grouped by source, so each source is one transaction.
    let current:
      | { name: string; sourceId: number; pages: number; chunks: number; changes: object[]; client: import('pg').PoolClient }
      | undefined;
    const finish = async () => {
      if (!current) return;
      const { client, sourceId, name, pages, chunks, changes } = current;
      current = undefined;
      try {
        // Started when the snapshot was made: that's how current the pages are, and schedules
        // count from it. "snapshot" shows in the By column, as "schedule" does for scheduled runs.
        await client.query(
          `INSERT INTO ingestion_runs (source_id, kind, status, started_by, created_at, started_at, finished_at,
             pages_crawled, pages_added, chunks_reused, changes)
           VALUES ($1, 'Update', 'Succeeded', 'snapshot', $2, now(), now(), $3, $3, $4, $5)`,
          [sourceId, header.createdAt, pages, chunks, JSON.stringify(changes)],
        );
        await client.query('COMMIT');
        result.loaded.push({ name, pages, chunks });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    };

    try {
      for (let next = await lines.next(); !next.done; next = await lines.next()) {
        if (!next.value) continue;
        const page = JSON.parse(next.value) as SnapshotPage;
        const sourceId = targets.get(page.source);
        if (sourceId === undefined) continue;
        if (current?.name !== page.source) {
          await finish();
          const client = await pool.connect();
          await client.query('BEGIN');
          current = { name: page.source, sourceId, pages: 0, chunks: 0, changes: [], client };
        }
        const { client } = current;
        const { rows } = await client.query(
          `INSERT INTO doc_pages (source_id, path, url, title, section, markdown, content_hash, is_code, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [sourceId, page.path, page.url, page.title, page.section, page.markdown, page.contentHash, page.isCode, page.updatedAt],
        );
        await client.query(
          `INSERT INTO doc_chunks (page_id, ordinal, heading_path, anchor, content, content_hash, embedding_model, embedding)
           SELECT $1, ordinal - 1, heading_path, anchor, content, content_hash, $2, vector::vector
           FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
             WITH ORDINALITY AS c(heading_path, anchor, content, content_hash, vector, ordinal)`,
          [
            rows[0].id, modelId, page.chunks.map((c) => c.headingPath), page.chunks.map((c) => c.anchor),
            page.chunks.map((c) => c.content), page.chunks.map((c) => c.contentHash),
            page.chunks.map((c) => decodeVector(c.embedding)),
          ],
        );
        current.changes.push({ path: page.path, title: page.title, change: 'added' });
        current.pages++;
        current.chunks += page.chunks.length;
      }
      await finish();
    } catch (error) {
      if (current) {
        await current.client.query('ROLLBACK').catch(() => {});
        current.client.release();
      }
      throw error;
    }
    return result;
  } finally {
    input.destroy();
  }
}

/** More than any snapshot should be, so a wrong URL can't fill the disk. */
const maxDownloadBytes = 1024 * 1_048_576;

/**
 * Downloads the snapshot to a temporary file, which the caller deletes. A failure (offline, a
 * firewall, no such release) is logged and returns undefined: the server then starts without it.
 */
async function download(url: string): Promise<string | undefined> {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'ideablade-docs-')), 'store.jsonl.gz');
  console.log(`Downloading the store snapshot from ${url}.`);
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
    let bytes = 0;
    const counted = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream).map((chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxDownloadBytes) throw new Error(`it is larger than ${maxDownloadBytes / 1_048_576} MB`);
      return chunk;
    });
    await pipeline(counted, createWriteStream(file));
    console.log(`Downloaded the store snapshot (${(bytes / 1_048_576).toFixed(1)} MB).`);
    return file;
  } catch (error) {
    console.warn(
      `Could not download the store snapshot: ${(error as Error).message}. The sources have no pages until they are ` +
        'ingested. To load it later, stop the server and run npm run load-snapshot.',
    );
    await rm(path.dirname(file), { recursive: true, force: true });
    return undefined;
  }
}

/**
 * Loads the snapshot in node/snapshot or, if there is none, the one at STORE_SNAPSHOT_URL (this
 * repository's store-snapshot release by default). Undefined if there is neither.
 */
export async function obtainSnapshot(): Promise<LoadResult | undefined> {
  const local = await loadSnapshot();
  if (local || !settings.storeSnapshotUrl) return local;
  const file = await download(settings.storeSnapshotUrl);
  if (!file) return undefined;
  try {
    return await loadSnapshot(file);
  } finally {
    await rm(path.dirname(file), { recursive: true, force: true });
  }
}

/** Logs what loadSnapshot did, for the server's startup and the CLI. */
export function reportLoad(result: LoadResult): void {
  const date = result.createdAt.slice(0, 10);
  for (const s of result.loaded) console.log(`Loaded ${s.name} from the snapshot of ${date}: ${s.pages} pages, ${s.chunks} chunks.`);
  for (const s of result.skipped) console.log(`Did not load ${s.name} from the snapshot: ${s.reason}.`);
}
