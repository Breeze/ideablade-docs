// npm run crawl [-- --url <entry URL>]: reads a source (by default the Breeze 3 site) and replaces
// the experiments' stored pages, and with them every chunk. Any URL a source can have works.
import { pool } from '../db.ts';
import { config } from '../config.ts';
import { crawlSource, detectKind } from '../site/kinds.ts';
import { savePages } from '../store.ts';
import { args } from './args.ts';

const url = args(['url']).options.url ?? config.siteUrl.href;
const started = performance.now();
const pages = await crawlSource({ kind: detectKind(url), url, includeCode: false }, (count) => console.log(`${count} pages`));
await savePages(pages);
console.log(`Stored ${pages.length} pages in ${((performance.now() - started) / 1000).toFixed(1)} s. Now run: npm run index`);
await pool.end();
