// What the admin client calls. Errors are problem details with a `detail` the client shows.

import express, { type Request, type Response } from 'express';
import type Provider from 'oidc-provider';
import { pool } from '../db.ts';
import { apiBearer, problem, requireAdmin } from './auth/bearer.ts';
import { adminScope } from './auth/provider.ts';
import { createUser, deleteUser, listUsers, setPassword, UserError } from './auth/users.ts';
import { modelId } from './embeddings.ts';
import { ingestion, listRuns, runKinds, type RunKind } from './ingestion.ts';
import { searchDocs } from './search.ts';
import { settings } from './settings.ts';
import { createSource, deleteSource, getSource, listSources, SourceError, updateSource, type Source } from './sources.ts';

const maxRuns = 50;

const badRequest = (response: Response, detail: string) => void response.status(400).json(problem(400, detail));

export function adminApi(provider: Provider): express.Router {
  const api = express.Router();
  api.use(express.json({ limit: '64kb' }));
  api.use(apiBearer(provider, adminScope));

  // Without the role check, so that the client can tell a user who isn't an admin.
  api.get('/me', (request, response) => {
    response.json({ name: request.caller!.user.email, isAdmin: request.caller!.user.isAdmin });
  });

  api.use(requireAdmin);

  // The whole store, and where assistants connect.
  api.get('/status', async (_request, response) => {
    const { rows } = await pool.query(
      `SELECT (SELECT count(*)::int FROM doc_pages) AS pages,
         (SELECT count(*)::int FROM doc_chunks) AS chunks,
         (SELECT count(*)::int FROM doc_chunks WHERE embedding_model <> $1) AS "outdatedChunks"`,
      [modelId],
    );
    response.json({ ...rows[0], embeddingModel: modelId, mcpUrl: settings.mcpResource });
  });

  /** Each source with its store and its latest run: what the navigation shows. */
  api.get('/sources', async (_request, response) => {
    const sources = await listSources();
    const facts = await sourceFacts(null);
    response.json(sources.map((source) => withFacts(source, facts)));
  });

  api.post('/sources', async (request, response) => {
    let source: Source;
    try {
      source = await createSource(request.body ?? {});
    } catch (error) {
      if (error instanceof SourceError) return badRequest(response, error.message);
      throw error;
    }
    response.status(201).location(`/api/sources/${source.id}`).json(withFacts(source, new Map()));
  });

  api.get('/sources/:id', async (request, response) => {
    const source = await getSource(Number(request.params.id));
    if (!source) return void response.status(404).end();
    response.json(withFacts(source, await sourceFacts(source.id)));
  });

  api.put('/sources/:id', async (request, response) => {
    let source: Source | undefined;
    try {
      source = await updateSource(Number(request.params.id), request.body ?? {});
    } catch (error) {
      if (error instanceof SourceError) return badRequest(response, error.message);
      throw error;
    }
    if (!source) return void response.status(404).end();
    response.json(withFacts(source, await sourceFacts(source.id)));
  });

  api.delete('/sources/:id', async (request, response) => {
    const result = await deleteSource(Number(request.params.id));
    if (result === 'missing') return void response.status(404).end();
    if (result === 'busy')
      return void response.status(409).json(problem(409, 'A run of this source is queued or running. Cancel it first.'));
    response.status(204).end();
  });

  api.get('/sources/:id/pages', async (request, response) => {
    const source = await getSource(Number(request.params.id));
    if (!source) return void response.status(404).end();
    const { rows } = await pool.query(
      `SELECT p.id, p.path, p.url, p.title, p.section, p.is_code AS "isCode", p.updated_at AS "updatedAt",
         count(c.id)::int AS chunks
       FROM doc_pages p LEFT JOIN doc_chunks c ON c.page_id = p.id WHERE p.source_id = $1
       GROUP BY p.id ORDER BY p.is_code, p.path`,
      [source.id],
    );
    response.json(rows);
  });

  api.get('/pages/:id', async (request, response) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id)) return void response.status(404).end();
    const { rows } = await pool.query(
      `SELECT p.title, p.url, coalesce(json_agg(json_build_object(
           'ordinal', c.ordinal, 'headingPath', c.heading_path, 'content', c.content) ORDER BY c.ordinal)
         FILTER (WHERE c.id IS NOT NULL), '[]') AS chunks
       FROM doc_pages p LEFT JOIN doc_chunks c ON c.page_id = p.id WHERE p.id = $1 GROUP BY p.id`,
      [id],
    );
    if (!rows[0]) return void response.status(404).end();
    response.json(rows[0]);
  });

  // The same search as the MCP tool's (search_code's with code=true), to see what an assistant would get: in every source, or in one.
  api.get('/search', async (request, response) => {
    const q = typeof request.query.q === 'string' ? request.query.q : '';
    const section = typeof request.query.section === 'string' ? request.query.section : null;
    const sourceId = typeof request.query.source === 'string' && request.query.source ? Number(request.query.source) : null;
    if (sourceId !== null && !Number.isInteger(sourceId)) return badRequest(response, 'Unknown source.');
    const code = request.query.code === 'true';
    response.json(q.trim() ? await searchDocs(q, { sourceId, section, code }, 10) : { hits: [], warning: null });
  });

  api.get('/sources/:id/runs', async (request, response) => {
    const source = await getSource(Number(request.params.id));
    if (!source) return void response.status(404).end();
    response.json(await listRuns(source.id, maxRuns));
  });

  api.post('/sources/:id/runs', async (request: Request, response) => {
    const source = await getSource(Number(request.params.id));
    if (!source) return void response.status(404).end();
    const { kind, allowLargeRemoval } = request.body ?? {};
    if (!runKinds.includes(kind)) return badRequest(response, 'Unknown kind of run.');
    const run = await ingestion.start(source.id, kind as RunKind, request.caller!.user.email, allowLargeRemoval === true);
    if (!run) return void response.status(409).json(problem(409, 'A run of this source is already queued or running.'));
    response.status(202).json(run);
  });

  api.post('/runs/:id/cancel', async (request, response) => {
    if (!(await ingestion.cancel(Number(request.params.id))))
      return void response.status(409).json(problem(409, "That run isn't queued or running."));
    response.status(202).end();
  });

  api.get('/users', async (_request, response) => {
    response.json(await listUsers());
  });

  api.post('/users', async (request, response) => {
    const { email, password, isAdmin } = request.body ?? {};
    try {
      await createUser(email, password, isAdmin === true);
    } catch (error) {
      if (error instanceof UserError) return badRequest(response, error.message);
      throw error;
    }
    response.status(204).end();
  });

  api.put('/users/:id/password', async (request, response) => {
    try {
      if (!(await setPassword(String(request.params.id), request.body?.password))) return void response.status(404).end();
    } catch (error) {
      if (error instanceof UserError) return badRequest(response, error.message);
      throw error;
    }
    response.status(204).end();
  });

  api.delete('/users/:id', async (request, response) => {
    const id = String(request.params.id);
    // This also means that there is always an admin left.
    if (request.caller!.user.id === id) return badRequest(response, "You can't delete your own account.");
    if (!(await deleteUser(id))) return void response.status(404).end();
    response.status(204).end();
  });

  return api;
}

type Facts = {
  pages: number;
  /** Code files. */
  files: number;
  chunks: number;
  outdatedChunks: number;
  updatedAt: Date | null;
  activeRun: { id: number; kind: RunKind; status: 'Queued' | 'Running'; stage: string | null } | null;
  lastRun: { id: number; kind: RunKind; status: string; finishedAt: Date | null } | null;
};

/** What is stored for each source (or one), and its runs now and last. */
async function sourceFacts(sourceId: number | null): Promise<Map<number, Facts>> {
  const { rows } = await pool.query(
    `SELECT s.id,
       (SELECT count(*)::int FROM doc_pages p WHERE p.source_id = s.id AND NOT p.is_code) AS pages,
       (SELECT count(*)::int FROM doc_pages p WHERE p.source_id = s.id AND p.is_code) AS files,
       (SELECT count(*)::int FROM doc_chunks c JOIN doc_pages p ON p.id = c.page_id WHERE p.source_id = s.id) AS chunks,
       (SELECT count(*)::int FROM doc_chunks c JOIN doc_pages p ON p.id = c.page_id
          WHERE p.source_id = s.id AND c.embedding_model <> $2) AS "outdatedChunks",
       (SELECT max(updated_at) FROM doc_pages p WHERE p.source_id = s.id) AS "updatedAt",
       (SELECT json_build_object('id', r.id, 'kind', r.kind, 'status', r.status, 'stage', r.stage)
          FROM ingestion_runs r WHERE r.source_id = s.id AND r.status IN ('Queued', 'Running')
          ORDER BY r.id LIMIT 1) AS "activeRun",
       (SELECT json_build_object('id', r.id, 'kind', r.kind, 'status', r.status, 'finishedAt', r.finished_at)
          FROM ingestion_runs r WHERE r.source_id = s.id AND r.status NOT IN ('Queued', 'Running')
          ORDER BY r.id DESC LIMIT 1) AS "lastRun"
     FROM sources s WHERE $1::int IS NULL OR s.id = $1`,
    [sourceId, modelId],
  );
  return new Map(rows.map(({ id, ...facts }) => [id as number, facts as Facts]));
}

const withFacts = (source: Source, facts: Map<number, Facts>) => ({
  ...source,
  ...(facts.get(source.id) ?? { pages: 0, files: 0, chunks: 0, outdatedChunks: 0, updatedAt: null, activeRun: null, lastRun: null }),
});
