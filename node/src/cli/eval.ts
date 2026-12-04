// npm run eval -- [--chunkers a,b] [--methods m,n] [--rerankers r,s] [--questions 1-24]
//
// Runs every question through every combination and reports, per combination:
//   hit@1  the first result is from a page that answers the question
//   hit@5  one of the first five is (what the .NET retrieval check counted)
//   hit@6  one of the first six is (what search_docs returns by default)
//   hit@10 one of the first ten is
//   MRR    mean of 1/rank of the first right result, 0 below rank 5 (as the .NET check)
//   ms     time per question; the first question of each reranker is left out (it loads the model)
// Results go to evals/results/, one JSON file per run.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chunkCounts } from '../store.ts';
import { pool } from '../db.ts';
import { methods, search, type Method } from '../retrieve.ts';
import { getReranker } from '../rerank.ts';
import { config } from '../config.ts';
import { args } from './args.ts';

type Question = { q: string; pages: string[] };

const { options } = args(['chunkers', 'methods', 'rerankers', 'questions']);
const root = path.resolve(import.meta.dirname, '..', '..');
const all: Question[] = JSON.parse(await readFile(path.join(root, 'evals', 'questions.json'), 'utf8')).questions;

// --questions 1-24 or 25-68: a range, 1-based.
const [from, to] = (options.questions ?? `1-${all.length}`).split('-').map(Number);
const questions = all.slice(from! - 1, to);

const indexed = (await chunkCounts()).map((c) => c.chunker);
const chunkers = options.chunkers?.split(',') ?? indexed;
for (const c of chunkers) if (!indexed.includes(c)) throw new Error(`Chunker "${c}" isn't indexed. Run: npm run index ${c}`);

const chosenMethods = (options.methods?.split(',') ?? ['vector', 'keyword', 'hybrid', 'hybrid+rerank']) as Method[];
for (const m of chosenMethods) if (!methods.includes(m)) throw new Error(`Unknown method "${m}". Choose from: ${methods.join(', ')}.`);
const rerankers = (options.rerankers?.split(',') ?? [config.defaultReranker]).map((r) => getReranker(r).name);

type Run = { chunker: string; method: Method; reranker?: string; ranks: (number | null)[]; ms: number[] };
const runs: Run[] = [];
const k = 10;
const top = 5;

for (const chunker of chunkers)
  for (const method of chosenMethods)
    for (const reranker of method.endsWith('+rerank') ? rerankers : [undefined]) {
      const run: Run = { chunker, method, reranker, ranks: [], ms: [] };
      const label = `${chunker} ${method}${reranker ? ` ${reranker}` : ''}`;
      for (const [i, { q, pages }] of questions.entries()) {
        if (process.stdout.isTTY) process.stdout.write(`\r${label}: ${i + 1}/${questions.length}   `);
        const started = performance.now();
        const results = await search(q, { chunker, method, reranker, k });
        run.ms.push(performance.now() - started);
        const rank = results.findIndex((r) => pages.includes(r.path)) + 1;
        run.ranks.push(rank > 0 ? rank : null);
      }
      runs.push(run);
    }
if (process.stdout.isTTY) process.stdout.write('\r'.padEnd(80) + '\r');

const summary = runs.map((r) => {
  const n = r.ranks.length;
  const within = (limit: number) => r.ranks.filter((x) => x !== null && x <= limit).length;
  const timed = r.reranker ? r.ms.slice(1) : r.ms;
  return {
    chunker: r.chunker,
    method: r.method + (r.reranker ? ` (${r.reranker})` : ''),
    'hit@1': `${within(1)}/${n}`,
    'hit@5': `${within(top)}/${n}`,
    'hit@6': `${within(6)}/${n}`,
    'hit@10': `${within(k)}/${n}`,
    MRR: Number((r.ranks.reduce<number>((s, x) => s + (x !== null && x <= top ? 1 / x : 0), 0) / n).toFixed(3)),
    ms: Math.round(timed.reduce((s, x) => s + x, 0) / Math.max(1, timed.length)),
  };
});
console.log(`${questions.length} questions (${from}-${to}). A result counts when it's from a page that answers the question.`);
console.table(summary);

// Every question that some combination missed, with each combination's rank.
const missed = questions.map((_, i) => i).filter((i) => runs.some((r) => !r.ranks[i] || r.ranks[i]! > top));
if (missed.length) {
  console.log(`Ranks of the first right result for questions missed somewhere ("-" = not in the first ${k}):`);
  runs.forEach((r, j) => console.log(`  [${j}] ${r.chunker} ${r.method}${r.reranker ? ` (${r.reranker})` : ''}`));
  for (const i of missed)
    console.log(`  ${runs.map((r) => String(r.ranks[i] ?? '-').padStart(2)).join(' ')}  ${from! + i}. ${questions[i]!.q}`);
}

const results = path.join(root, 'evals', 'results');
await mkdir(results, { recursive: true });
const file = path.join(results, `eval-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
await writeFile(file, JSON.stringify({ questions: questions.map((q) => q.q), runs, summary }, null, 2));
console.log(`Saved ${path.relative(root, file)}`);
await pool.end();
