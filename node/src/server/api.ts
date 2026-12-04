// What the admin client calls: the same routes, fields and status codes as the .NET server's
// AdminApi.cs, so the Angular client works with either. Errors are problem details with a
// `detail` the client shows.

import express, { type Request, type Response } from 'express';
import type Provider from 'oidc-provider';
import { config } from '../config.ts';
import { pool } from '../db.ts';
import { apiBearer, problem, requireAdmin } from './auth/bearer.ts';
import { adminScope } from './auth/provider.ts';
import { createUser, deleteUser, listUsers, setPassword, UserError } from './auth/users.ts';
import { modelId } from './embeddings.ts';
import { ingestion, listRuns, runKinds, type RunKind } from './ingestion.ts';
import { searchDocs } from './search.ts';
import { settings } from './settings.ts';

const maxRuns = 50;
const maxHours = 24 * 30;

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

  api.get('/status', async (_request, response) => {
    const { rows } = await pool.query(
      `SELECT (SELECT count(*)::int FROM doc_pages) AS pages,
         (SELECT count(*)::int FROM doc_chunks) AS chunks,
         (SELECT count(*)::int FROM doc_chunks WHERE embedding_model <> $1) AS "outdatedChunks",
         (SELECT max(updated_at) FROM doc_pages) AS "updatedAt"`,
      [modelId],
    );
    response.json({ ...rows[0], embeddingModel: modelId, sourceUrl: config.siteUrl.href, mcpUrl: settings.mcpResource });
  });

  api.get('/pages', async (_request, response) => {
    const { rows } = await pool.query(
      `SELECT p.id, p.path, p.url, p.title, p.section, p.updated_at AS "updatedAt", count(c.id)::int AS chunks
       FROM doc_pages p LEFT JOIN doc_chunks c ON c.page_id = p.id GROUP BY p.id ORDER BY p.path`,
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

  // The same search as the MCP tool's, to see what an assistant would get.
  api.get('/search', async (request, response) => {
    const q = typeof request.query.q === 'string' ? request.query.q : '';
    const section = typeof request.query.section === 'string' ? request.query.section : null;
    response.json(q.trim() ? await searchDocs(q, section, 10) : { hits: [], warning: null });
  });

  api.get('/runs', async (_request, response) => {
    response.json(await listRuns(maxRuns));
  });

  api.post('/runs', async (request: Request, response) => {
    const { kind, allowLargeRemoval } = request.body ?? {};
    if (!runKinds.includes(kind)) return badRequest(response, 'Unknown kind of run.');
    const run = await ingestion.start(kind as RunKind, request.caller!.user.email, allowLargeRemoval === true);
    if (!run) return void response.status(409).json(problem(409, 'A run is already queued or running.'));
    response.status(202).location(`/api/runs/${run.id}`).json(run);
  });

  api.post('/runs/:id/cancel', (request, response) => {
    if (!ingestion.cancel(Number(request.params.id)))
      return void response.status(409).json(problem(409, "That run isn't running."));
    response.status(202).end();
  });

  api.get('/settings', async (_request, response) => {
    const { rows } = await pool.query('SELECT update_every_hours AS "updateEveryHours" FROM ingestion_settings');
    response.json(rows[0]);
  });

  api.put('/settings', async (request, response) => {
    const hours = request.body?.updateEveryHours ?? null;
    if (hours !== null && !(Number.isInteger(hours) && hours >= 1 && hours <= maxHours))
      return badRequest(response, `The interval must be from 1 to ${maxHours} hours.`);
    await pool.query('UPDATE ingestion_settings SET update_every_hours = $1', [hours]);
    response.status(204).end();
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
