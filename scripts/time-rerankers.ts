// Times each reranker on the same candidates: the hybrid search's best for three questions.
// Usage: node scripts/time-rerankers.ts [reranker ...]   (RERANK_DEVICE=dml to use the GPU)
import { config } from '../src/config.ts';
import { pool } from '../src/db.ts';
import { rerankers, getReranker, score } from '../src/rerank.ts';
import { search } from '../src/retrieve.ts';
import { chunkText } from '../src/chunkers/types.ts';

const questions = [
  'How do I undo the edits a user made?',
  'Keep unsaved changes in local storage so they survive a page reload',
  'EntityManager.saveChanges',
];
const candidates = await Promise.all(
  questions.map(async (q) => (await search(q, { method: 'hybrid', k: config.rerankCandidates })).map(chunkText)),
);
const chosen = process.argv.length > 2 ? process.argv.slice(2).map(getReranker) : rerankers;
console.log(`device ${config.rerankDevice}, ${config.rerankCandidates} candidates, at most ${config.rerankMaxTokens} tokens`);

for (const info of chosen) {
  let started = performance.now();
  await score(info, questions[0]!, candidates[0]!.slice(0, 2));
  const load = performance.now() - started;
  started = performance.now();
  for (const [i, q] of questions.entries()) await score(info, q, candidates[i]!);
  const each = (performance.now() - started) / questions.length;
  console.log(`${info.name.padEnd(15)} load ${(load / 1000).toFixed(1)} s, then ${(each / 1000).toFixed(2)} s per question`);
}
await pool.end();
