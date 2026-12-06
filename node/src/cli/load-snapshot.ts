// npm run load-snapshot: loads the store snapshot into the sources that have no pages yet, for a
// store that was created without it: snapshot/store.jsonl.gz if it's there, otherwise the one at
// STORE_SNAPSHOT_URL. A new database loads it by itself.
// Stop the server first: a running ingestion could store the same source's pages at the same time.

import { pool } from '../db.ts';
import { migrate } from '../server/schema.ts';
import { obtainSnapshot, reportLoad } from '../server/snapshot.ts';

try {
  await migrate();
  const result = await obtainSnapshot();
  if (!result) console.log('There is no store snapshot to load.');
  else reportLoad(result);
} finally {
  await pool.end();
}
