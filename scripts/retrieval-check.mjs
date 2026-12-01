// Measures search quality: each question has the pages that answer it, and the check is whether
// one of them is among the first five results. It compares the hybrid search with each half
// alone, as ranked in the same results. Run it before and after changing the chunker, the
// embedding model or the search. Needs the server running in Development and a filled store.
// Usage: node scripts/retrieval-check.mjs
import { api, authorizeUrl, getTokens, origin, signIn } from './oauth-client.mjs';

const top = 5;
// What the search achieved when this check was written. It is a baseline, not a target: the check
// fails when a change makes the search worse.
const baseline = 21;

const questions = [
  ['How do I install Breeze and run a first query?', ['guide/getting-started']],
  ['How do I use Breeze with Angular signals?', ['guide/angular']],
  ['How can my React component re-render when an entity changes?', ['guide/react']],
  ['How do I filter a query on two conditions combined with or?', ['query/predicates', 'guide/querying']],
  ['How do I load related entities together with the main ones?',
    ['query/shaping', 'guide/navigation-properties', 'guide/querying', 'query/examples']],
  ['page through results and get the total count', ['query/shaping', 'query/examples', 'guide/querying']],
  ['Return only some columns instead of whole entities', ['query/projections']],
  ['How do I query data that is already in the cache without going to the server?',
    ['query/locally', 'guide/entitymanager-and-caching']],
  ['executeQueryLocally', ['api/classes/EntityManager', 'query/locally']],
  ['EntityManager.saveChanges', ['api/classes/EntityManager', 'guide/saving-changes']],
  ['How do I undo the edits a user made?', ['guide/change-tracking', 'api/classes/EntityManager']],
  ['What happens when someone else changed the record before I saved it?',
    ['guide/saving-changes', 'guide/error-handling']],
  ['How do I write my own validator?', ['guide/validation', 'api/classes/Validator']],
  ['Keep unsaved changes in local storage so they survive a page reload', ['guide/export-import']],
  ['What breaks when I upgrade from Breeze 2?', ['guide/migrating-from-2x']],
  ['Dates are off by a few hours because of the time zone', ['guide/date-and-time']],
  ['Generate TypeScript classes from the server metadata', ['guide/generating-entities']],
  ['Add a computed property to an entity class', ['guide/extending-entities']],
  ['camelCase on the client and PascalCase on the server',
    ['server/namingconvention', 'api/classes/NamingConvention']],
  ['My web service is not a Breeze server. How do I describe its entities?',
    ['metadata/by-hand', 'metadata/index', 'metadata/', 'server/', 'server/jsonresultsadapter']],
  ['Add an authorization header to every request',
    ['server/transport', 'guide/configuration', 'guide/angular', 'guide/extensions',
      'api/classes/AjaxFetchAdapter', 'api/interfaces/AjaxAdapter']],
  ['How do I unit test code that uses an EntityManager?', ['guide/testing']],
  ['MergeStrategy.PreserveChanges', ['api/classes/MergeStrategy', 'guide/entitymanager-and-caching']],
  ['Several saves at the same time fail', ['guide/extensions', 'guide/saving-changes']],
];

await signIn(authorizeUrl({
  client_id: 'breeze-docs-admin', redirect_uri: `${origin}/callback`, scope: 'docs.admin', resource: api,
}).url);
const { access_token: token, error } = await getTokens({
  client_id: 'breeze-docs-admin', redirect_uri: `${origin}/callback`, scope: 'docs.admin', resource: api,
}, { consent: false });
if (!token) throw new Error(error);

let found = 0;
let reciprocal = 0;
for (const [question, expected] of questions) {
  const response = await fetch(`${api}/search?q=${encodeURIComponent(question)}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`The search answered ${response.status}`);
  const { hits, warning } = await response.json();
  if (warning) throw new Error(warning);

  const rank = hits.findIndex(hit => expected.includes(hit.path)) + 1;
  const hit = hits[rank - 1];
  if (rank > 0 && rank <= top) {
    found++;
    reciprocal += 1 / rank;
  }
  const detail = hit
    ? `#${rank} ${hit.path} (vector ${hit.vectorRank ?? '-'}, keyword ${hit.keywordRank ?? '-'})`
    : `not found; got ${[...new Set(hits.slice(0, top).map(h => h.path))].join(', ')}`;
  console.log(`${rank > 0 && rank <= top ? 'ok  ' : 'MISS'} ${question}\n       ${detail}`);
}

console.log(`\nIn the first ${top}: ${found} of ${questions.length}. `
  + `Mean reciprocal rank: ${(reciprocal / questions.length).toFixed(2)}.`);
process.exitCode = found >= baseline ? 0 : 1;
