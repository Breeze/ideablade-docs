// npm run export-sources: writes the store's sources to sources.json, which a new database starts
// with (see seedSources). Run it after adding or changing sources, and commit the file.

import { pool } from '../db.ts';
import { exportSources, seedFile } from '../server/sources.ts';

const count = await exportSources();
console.log(`Wrote ${count} sources to ${seedFile}.`);
await pool.end();
