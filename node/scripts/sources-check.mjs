// Checks sources from outside: the admin API (adding, refusing bad input, runs per source, the
// queue and the schedule) and the MCP tools across sources. It adds the IdeaBlade Validation
// source if the store doesn't have it, and ingests it, and it expects the Breeze 3 site
// (https://breeze.github.io/breeze-client-v3/, under any name) with pages.
// Needs the server running in development. Usage: node scripts/sources-check.mjs
import { api, authorizeUrl, callMcp, getTokens, mcp, origin, signIn } from './oauth-client.mjs';

const validation = {
  name: 'IdeaBlade Validation',
  url: 'https://github.com/Breeze/ideablade-validation/blob/main/README.md',
  description:
    'IdeaBlade Validation (npm ideablade-validation, NuGet IdeaBlade.Validation): a rules engine for validation ' +
    'shared by TypeScript clients and .NET servers. The rules live in JSON metadata; it integrates with Angular, ' +
    'React and Breeze.',
  updateEveryHours: null,
};

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  ${detail}`}`);
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Tokens: the admin client's for the API, a registered client's for MCP.
await signIn(authorizeUrl({ client_id: 'ideablade-docs-admin', redirect_uri: `${origin}/callback`, scope: 'docs.admin' }).url);
const admin = await getTokens({
  client_id: 'ideablade-docs-admin', redirect_uri: `${origin}/callback`, scope: 'docs.admin offline_access', resource: api,
}, { consent: false });
const registered = await (await fetch(`${origin}/connect/register`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ client_name: 'Sources check', redirect_uris: ['http://127.0.0.1:33419/callback'] }),
})).json();
const user = await getTokens({
  client_id: registered.client_id, redirect_uri: 'http://127.0.0.1:33419/callback', scope: 'docs.read', resource: mcp,
});
if (!admin.access_token || !user.access_token) throw new Error(`No tokens: ${JSON.stringify({ admin, user })}`);

const call = async (method, path, body) => {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: { authorization: `Bearer ${admin.access_token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};
const waitFor = async (sourceId, runId, minutes = 10) => {
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await sleep(2000)) {
    const run = (await call('GET', `/sources/${sourceId}/runs`)).body.find(r => r.id === runId);
    if (run && run.status !== 'Queued' && run.status !== 'Running') return run;
  }
  throw new Error(`Run ${runId} did not finish.`);
};

// Adding sources, and what is refused
let sources = (await call('GET', '/sources')).body;
const breeze = sources.find(s => s.url === 'https://breeze.github.io/breeze-client-v3/');
check('the store has a Breeze 3 site with pages', breeze?.kind === 'site' && breeze.pages > 100, JSON.stringify(breeze));
for (const [why, input] of [
  ['no name', { ...validation, name: ' ' }],
  ['the same name in other case', { ...validation, name: breeze.name.toUpperCase() }],
  ['http', { ...validation, name: 'x', url: 'http://example.com/' }],
  ['a GitHub file that is not Markdown', { ...validation, name: 'x', url: 'https://github.com/Breeze/ideablade-validation/blob/main/js/package.json' }],
  ['a user name in the URL', { ...validation, name: 'x', url: 'https://me@example.com/' }],
  ['a schedule of 0 hours', { ...validation, name: 'x', updateEveryHours: 0 }],
  ['code for a site', { ...validation, name: 'x', url: 'https://example.com/docs/', includeCode: true }],
  ['includeCode that is not a boolean', { ...validation, name: 'x', includeCode: 'yes' }],
]) {
  const result = await call('POST', '/sources', input);
  check(`a source is refused with ${why}`, result.status === 400 && typeof result.body?.detail === 'string', JSON.stringify(result));
}

let source = sources.find(s => s.name === validation.name);
if (!source) {
  const created = await call('POST', '/sources', validation);
  check('a GitHub source can be added', created.status === 201 && created.body.kind === 'github', JSON.stringify(created));
  source = created.body;
}

// Runs: one per source at a time, the queue across sources, cancelling a queued run
const update = await call('POST', `/sources/${source.id}/runs`, { kind: 'Update' });
check('an update starts', update.status === 202, JSON.stringify(update));
check('a second run of the same source is refused', (await call('POST', `/sources/${source.id}/runs`, { kind: 'Check' })).status === 409);
check('a source with a run is not deleted', (await call('DELETE', `/sources/${source.id}`)).status === 409);
const other = await call('POST', `/sources/${breeze.id}/runs`, { kind: 'Check' });
check('another source can queue a run meanwhile', other.status === 202 && other.body.status === 'Queued', JSON.stringify(other));
check('a queued run can be cancelled', (await call('POST', `/runs/${other.body.id}/cancel`)).status === 202);
const cancelled = (await call('GET', `/sources/${breeze.id}/runs`)).body.find(r => r.id === other.body.id);
check('the cancelled run says so', cancelled?.status === 'Canceled', JSON.stringify(cancelled));

const done = await waitFor(source.id, update.body.id);
check('the GitHub source is ingested', done.status === 'Succeeded' && done.pagesCrawled >= 5, JSON.stringify(done));
source = (await call('GET', `/sources/${source.id}`)).body;
const pages = (await call('GET', `/sources/${source.id}/pages`)).body;
check('its pages are listed under it', pages.filter(p => !p.isCode).length === source.pages && pages.some(p => p.path === '') && source.chunks > 0,
  `${pages.length} ${source.pages}`);
check('its pages link to GitHub', pages.every(p => p.url.startsWith('https://github.com/Breeze/ideablade-validation/blob/main/')));

const search = await call('GET', `/search?q=${encodeURIComponent('expression language dates')}&source=${source.id}`);
check('a search in one source finds only that source', search.body.hits.length > 0
  && search.body.hits.every(h => h.source === validation.name), JSON.stringify(search.body).slice(0, 300));
for (const [question, expected] of [
  ['How do I write validation rules in JSON metadata that the client and the server share?', validation.name],
  ['What are the parameters of EntityManager.saveChanges?', breeze.name],
]) {
  const hits = (await call('GET', `/search?q=${encodeURIComponent(question)}`)).body.hits;
  check(`a search of every source puts ${expected} first for "${question}"`, hits[0]?.source === expected,
    hits.map(h => h.source).join());
}

// The schedule, per source, counted from its last update: with an hourly schedule, Breeze 3 is
// updated within the next poll if its last update is older than an hour, and not otherwise.
const breezeInput = ({ name, url, description, includeCode }) => ({ name, url, description, includeCode });
const before = (await call('GET', `/sources/${breeze.id}/runs`)).body;
const lastUpdate = before.find(r => r.kind !== 'Check');
const due = !lastUpdate || Date.now() - Date.parse(lastUpdate.createdAt) >= 3_600_000;
await call('PUT', `/sources/${breeze.id}`, { ...breezeInput(breeze), updateEveryHours: 1 });
let scheduled;
for (const end = Date.now() + 40_000; !scheduled && Date.now() < end; await sleep(2000))
  scheduled = (await call('GET', `/sources/${breeze.id}/runs`)).body.find(r => r.startedBy === 'schedule' && r.id > before[0].id);
await call('PUT', `/sources/${breeze.id}`, { ...breezeInput(breeze), updateEveryHours: breeze.updateEveryHours });
check(due ? 'a source whose schedule is due is updated by it' : 'a source updated within the hour is not updated again',
  !!scheduled === due, scheduled ? JSON.stringify(scheduled) : 'no scheduled run within 40 s');
if (scheduled) {
  const finished = await waitFor(breeze.id, scheduled.id);
  check('the scheduled update of the site succeeds', finished.status === 'Succeeded', JSON.stringify(finished));
}

// MCP across sources
const tool = async (name, args) => (await callMcp(user.access_token, 'tools/call', { name, arguments: args })).body.result;
const textOf = result => result?.content?.[0]?.text ?? JSON.stringify(result);
const init = await callMcp(user.access_token, 'initialize', {
  protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'sources-check', version: '1' },
});
const instructions = init.body.result?.instructions ?? '';
check('the instructions name both sources with their descriptions',
  instructions.includes(`- ${breeze.name}: ${breeze.description}`) && /^- IdeaBlade Validation( \(with its code\))?: /m.test(instructions), instructions);

const inOne = textOf(await tool('search_docs', { query: 'date arithmetic in expressions', source: 'ideablade validation', limit: 4 }));
const sourceLines = [...inOne.matchAll(/^Source: (.+)$/gm)].map(m => m[1]);
check('search_docs takes a source by name, in any case', sourceLines.length > 0 && sourceLines.every(s => s === validation.name), inOne.slice(0, 300));
const unknown = await tool('search_docs', { query: 'x', source: 'Nope' });
check('an unknown source is an error that lists the sources', unknown?.isError && textOf(unknown).includes(`"${breeze.name}"`), textOf(unknown));

const home = await tool('read_page', { path: 'home' });
check('read_page asks for the source when a path is in more than one', home?.isError && textOf(home).includes('more than one source'), textOf(home));
const homeOfOne = textOf(await tool('read_page', { path: 'home', source: validation.name }));
check('read_page reads the page of the source it is given', homeOfOne.startsWith(`Source: ${validation.name}\nURL: `) && homeOfOne.includes('# IdeaBlade Validation'), homeOfOne.slice(0, 200));
const section = textOf(await tool('read_page', { path: 'docs/metadata', section: 'referencing-the-schema' }));
check('read_page finds a GitHub section by its GitHub anchor',
  section.includes('/docs/metadata.md#referencing-the-schema\n\n## Referencing the schema'), section.slice(0, 300));
const saveChanges = textOf(await tool('read_page', { path: 'api/classes/EntityManager#savechanges', source: breeze.name }));
check('read_page still finds VitePress sections', saveChanges.includes('#savechanges\n\n### saveChanges()'), saveChanges.slice(0, 200));

const listed = textOf(await tool('list_pages', {}));
check('list_pages groups the pages by source', listed.includes(`## ${breeze.name}\n`) && listed.includes(`## ${validation.name}\n`), listed.slice(0, 200));
const listedOne = textOf(await tool('list_pages', { source: validation.name, section: 'docs' }));
check('list_pages takes a source and a section', listedOne.includes('- docs/metadata: ') && !listedOne.includes(breeze.name), listedOne);

// Code, in a source that includes its code (the store's first, if any)
const withCode = (await call('GET', '/sources')).body.find(s => s.includeCode && s.files > 0);
if (!withCode) console.log('skip the code checks: no source includes its code');
else {
  const files = (await call('GET', `/sources/${withCode.id}/pages`)).body.filter(p => p.isCode);
  check('a source with code lists its code files', files.length === withCode.files && files.every(p => /\.[a-z0-9]+$/i.test(p.path)),
    `${files.length} ${withCode.files}`);
  const docsOnly = textOf(await tool('search_docs', { query: 'Program startup services configuration', limit: 10 }));
  const codeOnly = textOf(await tool('search_code', { query: 'Program startup services configuration', source: withCode.name, limit: 5 }));
  check('search_docs leaves code out', !docsOnly.includes('```csharp') && ![...docsOnly.matchAll(/^Path: (.+)$/gm)].some(m => files.some(f => f.path === m[1])),
    docsOnly.slice(0, 300));
  const hit = /^Path: (.+)#(L\d+(?:-L\d+)?)$/m.exec(codeOnly);
  check('search_code finds code with its lines', !!hit && /^URL: https:\/\/github\.com\/\S+#L\d+/m.test(codeOnly) && codeOnly.includes('```'),
    codeOnly.slice(0, 300));
  if (hit) {
    const lines = textOf(await tool('read_page', { path: `${hit[1]}#${hit[2]}`, source: withCode.name }));
    check('read_page returns the lines of a code file', /^(lines? \d+( to \d+)?) of \d+$/m.test(lines) && lines.includes(`#${hit[2]}\n`),
      lines.slice(0, 300));
    const wrong = await tool('read_page', { path: hit[1], source: withCode.name, section: 'savechanges' });
    check('a code file has only line sections', wrong?.isError && textOf(wrong).includes('L10-L40'), textOf(wrong));
  }
  const noCode = await tool('search_code', { query: 'x', source: breeze.name });
  check('search_code refuses a source without code', noCode?.isError && textOf(noCode).includes("doesn't include its code"), textOf(noCode));
  const listedFiles = textOf(await tool('list_pages', { source: withCode.name, files: true }));
  check('list_pages lists the code files', listedFiles.includes(`- ${files[0].path}\n`), listedFiles.slice(0, 200));
  check('the instructions mark the source with its code', instructions.includes(`- ${withCode.name} (with its code)`)
    && instructions.includes('search_code'));
}

console.log(failures === 0 ? '\nEverything passed.' : `\n${failures} check(s) failed.`);
process.exitCode = failures === 0 ? 0 : 1;
