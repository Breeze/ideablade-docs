// Compares the stored pages with the .NET server's store (same PostgreSQL, database breeze_docs).
// Both convert the same HTML, so their words and code blocks should match. Formatting may differ.
// Usage: node scripts/compare-with-dotnet.ts [path]   (with a path, prints both versions of that page)
import pg from 'pg';
import { config } from '../src/config.ts';

const ours = new pg.Client({ connectionString: config.databaseUrl });
const theirs = new pg.Client({ connectionString: config.databaseUrl.replace(/\/breeze_docs_node$/, '/breeze_docs') });
await Promise.all([ours.connect(), theirs.connect()]);

const mine = new Map((await ours.query('SELECT path, title, markdown FROM pages')).rows.map((r) => [r.path, r]));
const dotnet = new Map(
  (await theirs.query('SELECT "Path" AS path, "Title" AS title, "Markdown" AS markdown FROM "DocPages"')).rows.map((r) => [r.path, r]),
);

const only = process.argv[2];
if (only !== undefined) {
  // The lines that differ, side by side.
  const [a, b] = [mine.get(only)?.markdown.split('\n') ?? [], dotnet.get(only)?.markdown.split('\n') ?? []];
  for (let i = 0; i < Math.max(a.length, b.length); i++)
    if (a[i] !== b[i]) console.log(`${i + 1}\n  node:   ${JSON.stringify(a[i])}\n  dotnet: ${JSON.stringify(b[i])}`);
} else {
  const words = (md: string) => md.replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ');
  const codes = (md: string) => [...md.matchAll(/```[^\n]*\n([\s\S]*?)\n```/g)].map((m) => m[1]);
  let same = 0;
  let sameWords = 0;
  let sameCode = 0;
  let codeBlocks = 0;
  const differences: string[] = [];
  for (const [path, page] of dotnet) {
    const other = mine.get(path);
    if (!other) {
      differences.push(`missing here: ${path}`);
      continue;
    }
    if (other.title !== page.title) differences.push(`title ${path}: "${other.title}" vs "${page.title}"`);
    if (other.markdown === page.markdown) same++;
    const [a, b] = [words(other.markdown), words(page.markdown)];
    if (a.join(' ') === b.join(' ')) sameWords++;
    else {
      const i = a.findIndex((w, j) => w !== b[j]);
      differences.push(`words ${path} at word ${i}: "${a.slice(i - 3, i + 6).join(' ')}" vs "${b.slice(i - 3, i + 6).join(' ')}"`);
    }
    const [ca, cb] = [codes(other.markdown), codes(page.markdown)];
    codeBlocks += cb.length;
    sameCode += cb.filter((c, i) => ca[i] === c).length;
  }
  for (const path of mine.keys()) if (!dotnet.has(path)) differences.push(`only here: ${path}`);
  console.log(`${mine.size} pages here, ${dotnet.size} in .NET. Identical Markdown: ${same}. Same words: ${sameWords}.`);
  console.log(`Code blocks identical: ${sameCode} of ${codeBlocks}.`);
  console.log(differences.slice(0, 40).join('\n'));
  if (differences.length > 40) console.log(`... and ${differences.length - 40} more`);
}
await Promise.all([ours.end(), theirs.end()]);
