// npm run index [chunker ...]: splits the stored pages with each chunker (all if none are named),
// embeds what isn't cached yet, and replaces that chunker's chunks.
import { chunkers, getChunker } from '../chunkers/index.ts';
import { chunkText } from '../chunkers/types.ts';
import { pool } from '../db.ts';
import { DocsEmbeddings } from '../embed.ts';
import { chunkCounts, loadPages, saveChunks, type StoredChunk } from '../store.ts';

const selected = process.argv.length > 2 ? process.argv.slice(2).map(getChunker) : chunkers;
const pages = await loadPages();
if (pages.length === 0) throw new Error('No pages stored. Run: npm run crawl');
const embeddings = new DocsEmbeddings();

for (const chunker of selected) {
  const started = performance.now();
  const chunks: Omit<StoredChunk, 'embedding'>[] = [];
  for (const page of pages)
    (await chunker.split(page)).forEach((chunk, ordinal) => chunks.push({ ...chunk, path: page.path, ordinal }));

  const vectors = await embeddings.embedDocuments(chunks.map(chunkText), (done) =>
    process.stdout.write(`\r${chunker.name}: embedded ${done} new texts`),
  );
  await saveChunks(chunker.name, chunks.map((c, i) => ({ ...c, embedding: vectors[i]! })));
  console.log(`\r${chunker.name}: ${chunks.length} chunks in ${((performance.now() - started) / 1000).toFixed(1)} s          `);
}

console.table(await chunkCounts());
await pool.end();
