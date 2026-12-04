// npm run crawl: reads the whole site and replaces the stored pages (and with them every chunk).
import { pool } from '../db.ts';
import { crawl } from '../site/crawl.ts';
import { savePages } from '../store.ts';

const started = performance.now();
const pages = await crawl((count) => console.log(`${count} pages`));
await savePages(pages);
console.log(`Stored ${pages.length} pages in ${((performance.now() - started) / 1000).toFixed(1)} s. Now run: npm run index`);
await pool.end();
