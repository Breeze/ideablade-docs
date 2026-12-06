// npm run load-snapshot: loads snapshot/store.jsonl.gz into the sources that have no pages yet, for
// a store that was created before the snapshot was there. A new database loads it by itself.
// Stop the server first: a running ingestion could store the same source's pages at the same time.

import { pool } from '../db.ts';
import { migrate } from '../server/schema.ts';
import { loadSnapshot, reportLoad, snapshotFile } from '../server/snapshot.ts';

try {
  await migrate();
  const result = await loadSnapshot();
  if (!result) console.log(`There is no snapshot: ${snapshotFile} doesn't exist.`);
  else reportLoad(result);
} finally {
  await pool.end();
}
