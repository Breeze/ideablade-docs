// Ingestion: crawl the site, compare it with the store, embed what is new, and store it. Nothing
// is written until everything has been read and embedded, and then it's written in one
// transaction: searches see the old documentation or the new, and a failed run changes nothing.
//
// Runs happen in the background, one at a time, and the schedule starts updates. The queue and
// the cancellation live in this process: run one instance of the server.

import { chunkText } from '../chunkers/types.ts';
import { pool, toSql } from '../db.ts';
import { crawl } from '../site/crawl.ts';
import { hash, type Page } from '../site/extract.ts';
import { EmbeddingError, embedDocuments, embedQuery, modelId } from './embeddings.ts';
import { settings } from './settings.ts';

/**
 * Increase after changing the HTML conversion, the extractor or a chunker. The next update then
 * processes every page again, but only embeds chunks whose text is different.
 */
// 2: recursive chunks carry the anchor of the section they start in.
const pipelineVersion = 2;
/** Small enough that each request is quick on a laptop, so progress shows and Cancel works. */
const batchSize = 16;
const pollInterval = 30_000;

export const runKinds = ['Check', 'Update', 'Rebuild'] as const;
export type RunKind = (typeof runKinds)[number];
type Change = { path: string; title: string; change: 'added' | 'changed' | 'removed' };

/** A run as the admin client sees it. */
export type Run = {
  id: number;
  kind: RunKind;
  status: 'Queued' | 'Running' | 'Succeeded' | 'Failed' | 'Canceled';
  startedBy: string;
  allowLargeRemoval: boolean;
  requiresRemovalApproval: boolean;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  stage: string | null;
  pagesCrawled: number;
  pagesAdded: number;
  pagesChanged: number;
  pagesRemoved: number;
  chunksEmbedded: number;
  chunksReused: number;
  changes: Change[];
  error: string | null;
};

const runColumns = `id, kind, status, started_by AS "startedBy", allow_large_removal AS "allowLargeRemoval",
  requires_removal_approval AS "requiresRemovalApproval", created_at AS "createdAt", started_at AS "startedAt",
  finished_at AS "finishedAt", stage, pages_crawled AS "pagesCrawled", pages_added AS "pagesAdded",
  pages_changed AS "pagesChanged", pages_removed AS "pagesRemoved", chunks_embedded AS "chunksEmbedded",
  chunks_reused AS "chunksReused", changes, error`;

export async function listRuns(limit: number): Promise<Run[]> {
  return (await pool.query(`SELECT ${runColumns} FROM ingestion_runs ORDER BY id DESC LIMIT $1`, [limit])).rows;
}

async function saveRun(run: Run): Promise<void> {
  await pool.query(
    `UPDATE ingestion_runs SET status = $2, requires_removal_approval = $3, started_at = $4, finished_at = $5,
       stage = $6, pages_crawled = $7, pages_added = $8, pages_changed = $9, pages_removed = $10,
       chunks_embedded = $11, chunks_reused = $12, changes = $13, error = $14
     WHERE id = $1`,
    [
      run.id, run.status, run.requiresRemovalApproval, run.startedAt, run.finishedAt, run.stage, run.pagesCrawled,
      run.pagesAdded, run.pagesChanged, run.pagesRemoved, run.chunksEmbedded, run.chunksReused,
      JSON.stringify(run.changes), run.error,
    ],
  );
}

/** Errors whose message is meant for an admin. Anything else is logged, and the run says so. */
class CrawlError extends Error {}
class RefusedError extends Error {}

class IngestionService {
  private current?: { runId: number; controller: AbortController };
  private starting = Promise.resolve();
  private wakeUp?: () => void;
  private stopped = false;
  private loop?: Promise<void>;

  /** Queues a run, or returns null if one is already queued or running. */
  start(kind: RunKind, startedBy: string, allowLargeRemoval: boolean): Promise<Run | null> {
    // One at a time, so that two clicks can't both find nothing running.
    const result = this.starting.then(async () => {
      const { rowCount } = await pool.query("SELECT 1 FROM ingestion_runs WHERE status IN ('Queued', 'Running')");
      if (rowCount) return null;
      const { rows } = await pool.query(
        `INSERT INTO ingestion_runs (kind, status, started_by, allow_large_removal) VALUES ($1, 'Queued', $2, $3)
         RETURNING ${runColumns}`,
        [kind, startedBy, allowLargeRemoval],
      );
      this.wakeUp?.();
      return rows[0] as Run;
    });
    this.starting = result.then(() => {}, () => {});
    return result;
  }

  /** False if the run isn't the one running now. */
  cancel(runId: number): boolean {
    if (this.current?.runId !== runId) return false;
    this.current.controller.abort();
    return true;
  }

  begin(): void {
    this.loop = this.work();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.current?.controller.abort();
    this.wakeUp?.();
    await this.loop;
  }

  private async work(): Promise<void> {
    let cleanedUp = false;
    while (!this.stopped) {
      try {
        if (!cleanedUp) {
          await pool.query(
            `UPDATE ingestion_runs SET status = 'Failed', error = 'The server stopped during this run.', stage = null,
               finished_at = now() WHERE status = 'Running'`,
          );
          cleanedUp = true;
        }
        await this.startScheduledRun();
        while (!this.stopped && (await this.runNext())) {}
      } catch (error) {
        // Most likely the database is away. Try again at the next poll.
        if (!this.stopped) console.error('The ingestion service could not look for work:', error);
      }
      if (this.stopped) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pollInterval);
        this.wakeUp = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }

  private async startScheduledRun(): Promise<void> {
    const { rows } = await pool.query(
      `SELECT s.update_every_hours AS hours,
         (SELECT max(created_at) FROM ingestion_runs WHERE kind <> 'Check') AS last
       FROM ingestion_settings s`,
    );
    const { hours, last } = rows[0] as { hours: number | null; last: Date | null };
    // Counted from the last attempt, so a failing update isn't retried every 30 seconds.
    if (hours !== null && (!last || Date.now() - last.getTime() >= hours * 3_600_000))
      await this.start('Update', 'schedule', false);
  }

  private async runNext(): Promise<boolean> {
    const { rows } = await pool.query(`SELECT ${runColumns} FROM ingestion_runs WHERE status = 'Queued' ORDER BY id LIMIT 1`);
    const run = rows[0] as Run | undefined;
    if (!run) return false;

    const controller = new AbortController();
    this.current = { runId: run.id, controller };
    try {
      run.status = 'Running';
      run.startedAt = new Date();
      await saveRun(run);
      await runPipeline(run, controller.signal);
      run.status = 'Succeeded';
    } catch (error) {
      if (controller.signal.aborted) {
        run.status = 'Canceled';
        run.error = 'Canceled before anything was stored.';
      } else {
        console.error(`Ingestion run ${run.id} failed:`, error);
        run.status = 'Failed';
        run.requiresRemovalApproval = error instanceof RefusedError;
        run.error =
          error instanceof CrawlError || error instanceof EmbeddingError || error instanceof RefusedError
            ? error.message
            : 'Unexpected error. See the server log.';
      }
    } finally {
      this.current = undefined;
    }
    run.stage = null;
    run.finishedAt = new Date();
    await saveRun(run);
    return true;
  }
}

export const ingestion = new IngestionService();

async function runPipeline(run: Run, signal: AbortSignal): Promise<void> {
  const chunker = settings.chunker;
  const report = (stage: string) => {
    run.stage = stage;
    return saveRun(run);
  };

  // If Ollama isn't running, fail before the crawl, not after it.
  if (run.kind !== 'Check') await embedQuery('test');

  await report('Reading the site');
  let crawled: Page[];
  try {
    crawled = await crawl((count) => {
      run.pagesCrawled = count;
      void report('Reading the site');
    }, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    throw new CrawlError((error as Error).message, { cause: error });
  }
  const contentHash = (page: Page) => hash(`${pipelineVersion}\n${chunker.name}\n${page.markdown}`);

  await report('Comparing with the store');
  const { rows: storedRows } = await pool.query(
    `SELECT p.id, p.path, p.title, p.content_hash AS "contentHash",
       coalesce(bool_and(c.embedding_model = $1), true) AS "isCurrentModel"
     FROM doc_pages p LEFT JOIN doc_chunks c ON c.page_id = p.id GROUP BY p.id`,
    [modelId],
  );
  type Stored = { id: number; path: string; title: string; contentHash: string; isCurrentModel: boolean };
  const stored = new Map((storedRows as Stored[]).map((p) => [p.path, p]));

  const crawledPaths = new Set(crawled.map((p) => p.path));
  const added = crawled.filter((p) => !stored.has(p.path));
  const changed = crawled.filter((p) => {
    const old = stored.get(p.path);
    return old && (run.kind === 'Rebuild' || old.contentHash !== contentHash(p) || !old.isCurrentModel);
  });
  const removed = [...stored.values()].filter((p) => !crawledPaths.has(p.path));

  run.pagesAdded = added.length;
  run.pagesChanged = changed.length;
  run.pagesRemoved = removed.length;
  run.changes = [
    ...added.map((p): Change => ({ path: p.path, title: p.title, change: 'added' })),
    ...changed.map((p): Change => ({ path: p.path, title: p.title, change: 'changed' })),
    ...removed.map((p): Change => ({ path: p.path, title: p.title, change: 'removed' })),
  ];
  if (run.kind === 'Check') return;

  if (!run.allowLargeRemoval && removed.length > stored.size * settings.maxRemovedFraction)
    throw new RefusedError(
      `This would remove ${removed.length} of ${stored.size} pages, so nothing was changed. The site may be ` +
        'incomplete. If the pages really are gone, run the update again and allow the removal.',
    );

  const pages = [];
  for (const page of [...added, ...changed]) pages.push({ page, chunks: await chunker.split(page) });

  // Embed each distinct text once, and only if the store doesn't have its vector already.
  const texts = new Map<string, string>();
  for (const { chunks } of pages) for (const chunk of chunks) texts.set(hash(chunkText(chunk)), chunkText(chunk));
  const vectors = new Map<string, string>();
  if (run.kind !== 'Rebuild') {
    const { rows } = await pool.query(
      `SELECT DISTINCT ON (content_hash) content_hash AS hash, embedding::text AS vector
       FROM doc_chunks WHERE embedding_model = $1 AND content_hash = ANY($2)`,
      [modelId, [...texts.keys()]],
    );
    for (const row of rows as { hash: string; vector: string }[]) vectors.set(row.hash, row.vector);
  }
  run.chunksReused = vectors.size;

  const missing = [...texts].filter(([h]) => !vectors.has(h));
  for (let i = 0; i < missing.length; i += batchSize) {
    signal.throwIfAborted();
    await report(`Embedding (${run.chunksEmbedded} of ${missing.length} chunks)`);
    const batch = missing.slice(i, i + batchSize);
    const embedded = await embedDocuments(batch.map(([, text]) => text));
    batch.forEach(([h], j) => vectors.set(h, toSql(embedded[j]!)));
    run.chunksEmbedded += batch.length;
  }

  signal.throwIfAborted();
  await report('Saving');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const replaced = [...changed.map((p) => stored.get(p.path)!.id), ...removed.map((p) => p.id)];
    await client.query('DELETE FROM doc_pages WHERE id = ANY($1)', [replaced]);
    for (const { page, chunks } of pages) {
      const { rows } = await client.query(
        `INSERT INTO doc_pages (path, url, title, section, markdown, content_hash, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, now()) RETURNING id`,
        [page.path, page.url, page.title, page.section, page.markdown, contentHash(page)],
      );
      const hashes = chunks.map((c) => hash(chunkText(c)));
      await client.query(
        `INSERT INTO doc_chunks (page_id, ordinal, heading_path, anchor, content, content_hash, embedding_model, embedding)
         SELECT $1, ordinal - 1, heading_path, anchor, content, content_hash, $2, vector::vector
         FROM unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[])
           WITH ORDINALITY AS c(heading_path, anchor, content, content_hash, vector, ordinal)`,
        [
          rows[0].id, modelId, chunks.map((c) => c.headingPath), chunks.map((c) => c.anchor),
          chunks.map((c) => c.content), hashes, hashes.map((h) => vectors.get(h)!),
        ],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
