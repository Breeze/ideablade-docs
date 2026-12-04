// npm run search -- [--chunker heading] [--method hybrid+rerank] [--reranker gte-modernbert] [--k 6] <question>
import { pool } from '../db.ts';
import { methods, search, type Method } from '../retrieve.ts';
import { args } from './args.ts';

const { options, rest } = args(['chunker', 'method', 'reranker', 'k']);
const question = rest.join(' ');
if (!question) throw new Error('Usage: npm run search -- [--chunker c] [--method m] [--reranker r] [--k n] <question>');
if (options.method && !methods.includes(options.method as Method))
  throw new Error(`Unknown method "${options.method}". Choose one of: ${methods.join(', ')}.`);

const started = performance.now();
const results = await search(question, {
  chunker: options.chunker,
  method: options.method as Method | undefined,
  reranker: options.reranker,
  k: options.k ? Number(options.k) : undefined,
});
results.forEach((r, i) => {
  const scores = r.rerankScore === undefined ? `score ${Number(r.score).toFixed(3)}` : `rerank ${r.rerankScore.toFixed(2)}, was #${r.fusedRank}`;
  console.log(`${i + 1}. ${r.headingPath}  (${scores})\n   ${r.url}${r.anchor ? `#${r.anchor}` : ''}\n   ${r.content.slice(0, 160).replace(/\s+/g, ' ')}\n`);
});
console.log(`${((performance.now() - started) / 1000).toFixed(2)} s`);
await pool.end();
