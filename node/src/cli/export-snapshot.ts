// npm run export-snapshot: writes the store's pages and chunks, with their embeddings, to
// snapshot/store.jsonl.gz, which a new database loads on its first start (see server/snapshot.ts).
// Only documentation: no users, keys, OAuth data or ingestion history.

import { pool } from '../db.ts';
import { exportSnapshot, snapshotFile } from '../server/snapshot.ts';

try {
  const { sources, pages, chunks, bytes } = await exportSnapshot();
  console.log(`Wrote ${sources} sources, ${pages} pages and ${chunks} chunks to ${snapshotFile} (${(bytes / 1_048_576).toFixed(1)} MB).`);
} finally {
  await pool.end();
}
