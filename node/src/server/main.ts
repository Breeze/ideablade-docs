// npm start: migrates the database, adds the sources of sources.json to a new one (with their pages
// from the store snapshot, see snapshot.ts), makes sure there
// is an administrator, starts ingestion and the HTTP server. Ctrl+C stops it, letting a running ingestion end as canceled.

import { pool } from '../db.ts';
import { createApp } from './app.ts';
import { deleteExpired } from './auth/adapter.ts';
import { ensureFirstAdmin } from './auth/users.ts';
import { ingestion } from './ingestion.ts';
import { migrate } from './schema.ts';
import { obtainSnapshot, reportLoad } from './snapshot.ts';
import { seedFile, seedSources } from './sources.ts';
import { isProduction, settings } from './settings.ts';

if (await migrate()) {
  const added = await seedSources();
  if (added) {
    const loaded = await obtainSnapshot();
    if (loaded) reportLoad(loaded);
    const empty = added - (loaded?.loaded.length ?? 0);
    console.log(
      `Added ${added} sources from ${seedFile}.` +
        (empty ? ` ${empty} of them have no pages until they are ingested.` : ''),
    );
  }
}
await ensureFirstAdmin();
const app = await createApp();
ingestion.begin();
const cleanup = setInterval(() => deleteExpired().catch((error) => console.error('Cleanup failed:', error)), 3_600_000);

const server = app.listen(settings.port, () => {
  console.log(`IdeaBlade docs server on ${settings.origin} (${isProduction ? 'production' : 'development'}).`);
  console.log(`MCP: ${settings.mcpResource}. Reranker: ${settings.reranker?.name ?? 'none'}. Chunker: ${settings.chunker.name}.`);
  if (settings.reranker?.kind === 'claude' && !process.env.ANTHROPIC_API_KEY)
    console.warn('ANTHROPIC_API_KEY is not set, so searches will not be reranked. Set it in .env, or start without reranking (npm start).');
});

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  console.log('Stopping.');
  clearInterval(cleanup);
  server.close();
  server.closeAllConnections();
  await ingestion.stop();
  await pool.end();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
