// Checks the whole sign-in from outside, as a client would: discovery, registration, consent,
// tokens, the MCP tools and the admin API, and above all what must be refused.
// The checks of the retired .NET server, through oidc-provider's sign-in and consent pages.
// Needs the server running in development, and the same database settings as the server: it makes
// refresh tokens look older, and runs the app itself to cut it off from a client's site.
// Usage: node --env-file-if-exists=.env scripts/oauth-check.mjs
import { once } from 'node:events';
import { pool } from '../src/db.ts';
import { createApp } from '../src/server/app.ts';
import {
  api, authorizeUrl, browse, callMcp, follow, formAction, getTokens, hiddenFields, mcp, origin, post, signIn,
} from './oauth-client.mjs';

const claudeCode = 'https://claude.ai/oauth/claude-code-client-metadata';

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `  ${detail}`}`);
}

// Discovery
const challenge = await callMcp(null, 'tools/list');
const header = challenge.response.headers.get('www-authenticate') ?? '';
check('MCP without a token is a 401', challenge.response.status === 401, challenge.response.status);
check('one challenge, with the metadata address and the scope',
  header.match(/Bearer/g)?.length === 1 && header.includes('scope="docs.read"'), header);
for (const method of ['GET', 'POST', 'DELETE']) {
  const plain = await fetch(mcp, { method });
  check(`a plain ${method} to MCP gets the same challenge`,
    plain.status === 401 && plain.headers.get('www-authenticate') === header, plain.status);
}
const resource = await (await fetch(/resource_metadata="([^"]+)"/.exec(header)?.[1])).json();
check('resource is the MCP address', resource.resource === mcp, JSON.stringify(resource));
const metadata = await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json();
check('the issuer matches exactly', metadata.issuer === resource.authorization_servers[0], metadata.issuer);
check('only S256', metadata.code_challenge_methods_supported?.join() === 'S256', metadata.code_challenge_methods_supported);
check('metadata documents are supported', metadata.client_id_metadata_document_supported === true);
check('public clients are listed', metadata.token_endpoint_auth_methods_supported?.includes('none'),
  metadata.token_endpoint_auth_methods_supported);
check('iss is announced', metadata.authorization_response_iss_parameter_supported === true);
check('offline_access is listed', metadata.scopes_supported?.includes('offline_access'));
check('an unknown discovery address is a 404', (await fetch(`${origin}/.well-known/unknown`)).status === 404);

// Registration
const register = body => fetch(metadata.registration_endpoint, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const redirect = 'http://127.0.0.1:33418/callback';
const registered = await (await register({
  client_name: 'OAuth check', redirect_uris: [redirect], application_type: 'native',
})).json();
check('a client can register', !!registered.client_id, JSON.stringify(registered));
for (const bad of ['http://evil.example/callback', 'javascript:alert(1)', 'https://user@evil.example/'])
  check(`registration refuses ${bad}`, (await register({ redirect_uris: [bad] })).status === 400);

// Sign-in
const base = { client_id: registered.client_id, redirect_uri: redirect, scope: 'docs.read offline_access', resource: mcp };
const firstRequest = authorizeUrl(base);
const signedIn = await signIn(firstRequest.url);
check('signing in returns to the request',
  signedIn.status === 303 && new URL(signedIn.headers.get('location') ?? '', origin).pathname.startsWith('/connect/authorize'),
  `${signedIn.status} ${signedIn.headers.get('location')}`);

// Consent
const consentPage = await (await follow(firstRequest.url)).text();
check('consent names the client and where it redirects',
  consentPage.includes('OAuth check') && consentPage.includes('127.0.0.1:33418'));
check('consent warns about a program on this computer', consentPage.includes('any program here can claim'));
const forged = hiddenFields(consentPage);
forged.delete('form');
forged.set('consent', 'allow');
check('consent needs its antiforgery token',
  (await browse(formAction(consentPage), { method: 'POST', body: forged })).status === 400);

// Tokens for MCP
const tokens = await getTokens(base);
check('a registered client gets tokens', !!tokens.access_token && !!tokens.refresh_token, JSON.stringify(tokens));
check('the callback has iss and state', tokens.callback?.searchParams.get('iss') === metadata.issuer
  && tokens.callback?.searchParams.get('state') === 'test-state', tokens.callback);
const tools = await callMcp(tokens.access_token, 'tools/list');
check('the MCP tools are listed',
  tools.body.result?.tools.map(t => t.name).sort().join() === 'list_pages,read_page,search_code,search_docs', JSON.stringify(tools.body));
const callTool = async (name, args) =>
  (await callMcp(tokens.access_token, 'tools/call', { name, arguments: args })).body.result;
const textOf = result => result?.content?.[0]?.text ?? JSON.stringify(result);
const searched = await callTool('search_docs', { query: 'EntityManager.saveChanges', limit: 3 });
check('search_docs finds passages, by meaning too',
  !searched?.isError && textOf(searched).includes('saveChanges') && !textOf(searched).includes('unavailable'),
  textOf(searched).slice(0, 200));
check('read_page returns a page', textOf(await callTool('read_page', { path: 'query/predicates' })).includes('# Where clauses'));
check('list_pages lists a section', textOf(await callTool('list_pages', { section: 'query' })).includes('query/predicates'));
check('read_page says when there is no such page', (await callTool('read_page', { path: 'missing' }))?.isError === true);

// One section instead of a whole page: by anchor, by heading, and as path#anchor from a URL.
const sectionOf = async (args) => textOf(await callTool('read_page', { path: 'api/classes/EntityManager', ...args }));
const bySection = await sectionOf({ section: 'savechanges' });
check('read_page returns one section by its anchor',
  /^Source: .+\nURL: https:\/\/breeze\.github\.io\/breeze-client-v3\/api\/classes\/EntityManager#savechanges\n\n### saveChanges\(\)/.test(bySection)
    && !bySection.includes('### saveChangesValidateOnClient()') && bySection.length < 5000,
  bySection.slice(0, 200));
check('read_page finds a section by its heading', (await sectionOf({ section: 'saveChanges()' })) === bySection);
check('read_page takes path#anchor', (await sectionOf({ path: 'api/classes/EntityManager#savechanges' })) === bySection);
const noSection = await callTool('read_page', { path: 'api/classes/EntityManager', section: 'no-such-thing' });
check('read_page lists the sections when there is no such section',
  noSection?.isError === true && textOf(noSection).includes('saveChanges() (savechanges)'), textOf(noSection).slice(0, 200));
const anchored = await callTool('search_docs', { query: 'parameters of EntityManager.saveChanges', limit: 3 });
check('search results link to their section', /URL: \S+#\S+/.test(textOf(anchored)), textOf(anchored).slice(0, 300));
check('consent is asked for again', (await follow(authorizeUrl(base).url)).status === 200);

// Refusals
check('an MCP token is refused by the API',
  (await fetch(`${api}/status`, { headers: { authorization: `Bearer ${tokens.access_token}` } })).status === 401);
check('the sign-in cookie is refused by the API', (await browse(`${api}/status`)).status === 401);
const badToken = await callMcp('not-a-token', 'tools/list');
check('an invalid token is a 401 that says so', badToken.response.status === 401
  && badToken.response.headers.get('www-authenticate')?.includes('invalid_token'));

async function refused(name, parameters) {
  const response = await follow(authorizeUrl({ ...base, ...parameters }).url);
  const location = response.headers.get('location') ?? '';
  check(`refused: ${name}`,
    response.status !== 429 && (response.status >= 400 && response.status < 500 || location.includes('error=')) && !location.includes('evil.example')
    && !location.includes('code='), `${response.status} ${location}`);
}
await refused('another redirect address', { redirect_uri: 'https://evil.example/callback' });
await refused('another path on loopback', { redirect_uri: 'http://127.0.0.1:33418/other' });
await refused('the admin scope', { scope: 'docs.admin' });
await refused('the API as the resource', { resource: api });
await refused('an unknown resource', { resource: 'https://evil.example/mcp' });
await refused('PKCE plain', { code_challenge_method: 'plain' });
await refused('no PKCE', { code_challenge: undefined, code_challenge_method: undefined });
for (const id of ['https://localhost/client.json', 'https://127.0.0.1/client.json',
  'https://169.254.169.254/latest/meta-data', 'https://example.com/not-a-document'])
  await refused(`metadata document at ${id}`, { client_id: id, redirect_uri: 'https://evil.example/callback' });

// Refresh
const refresh = token => post('/connect/token', {
  grant_type: 'refresh_token', refresh_token: token, client_id: registered.client_id,
});
const refreshed = await (await refresh(tokens.refresh_token)).json();
check('refreshing replaces the refresh token',
  !!refreshed.access_token && refreshed.refresh_token !== tokens.refresh_token, JSON.stringify(refreshed));
check('the refreshed token works', (await callMcp(refreshed.access_token, 'tools/list')).response.ok);

// Using a code twice ends everything that came from it.
const reused = await post('/connect/token', tokens.exchange);
check('a code works only once', reused.status === 400, reused.status);
check('reusing a code revokes its tokens', (await callMcp(refreshed.access_token, 'tools/list')).response.status === 401);

// Claude Code's own metadata document. It lists loopback addresses without a port. Its request is
// the one Claude Code sends: prompt=consent keeps offline_access in it, which consent must grant.
const claudeCodeTokens = [];
for (const host of ['localhost', '127.0.0.1']) {
  const result = await getTokens({
    ...base, client_id: claudeCode, redirect_uri: `http://${host}:51234/callback`, prompt: 'consent',
  });
  check(`Claude Code's request works, on any ${host} port`,
    !!result.access_token && !!result.refresh_token && (await callMcp(result.access_token, 'tools/list')).response.ok,
    JSON.stringify(result));
  claudeCodeTokens.push(result);
}

// Reusing a refresh token. Claude Code can lose the answer to a refresh, or send a token twice.
const refreshAt = async (server, token) => {
  const response = await fetch(`${server}/connect/token`, {
    method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: token, client_id: claudeCode }),
  });
  return { status: response.status, ...(await response.json()) };
};
const mcpStatus = async token => (await callMcp(token, 'tools/list')).response.status;
/** As if the token had been used this much earlier. An opaque token is its own id in the database. */
const ageUse = async (token, seconds) => {
  const { rowCount } = await pool.query(
    `UPDATE oidc_payloads SET consumed_at = consumed_at - make_interval(secs => $2)
     WHERE id = $1 AND type = 'RefreshToken' AND consumed_at IS NOT NULL`, [token, seconds]);
  if (rowCount !== 1) throw new Error('The used refresh token is not in this database. Does the server use another DATABASE_URL?');
};
const [forOutage, { refresh_token: used }] = claudeCodeTokens;
const first = await refreshAt(origin, used);
const second = await refreshAt(origin, used);
check('a used refresh token works again at once', !!second.refresh_token && second.refresh_token !== first.refresh_token
  && await mcpStatus(second.access_token) === 200, JSON.stringify(second));
check('the first answer still works too', await mcpStatus(first.access_token) === 200);
await ageUse(used, 40);
const third = await refreshAt(origin, used);
check('a used refresh token works for a minute', !!third.access_token, JSON.stringify(third));
await ageUse(used, 21);
const late = await refreshAt(origin, used);
check('after a minute it is refused, however often it was used', late.status === 400 && late.error === 'invalid_grant',
  JSON.stringify(late));
check('and that revokes the access tokens',
  (await Promise.all([first, second, third].map(t => mcpStatus(t.access_token)))).every(s => s === 401));
check('and the refresh tokens',
  (await Promise.all([first, second, third].map(t => refreshAt(origin, t.refresh_token)))).every(t => t.error === 'invalid_grant'));

// A client's site that can't be reached. The app runs in this process, on the same database, with
// the fetch of Claude Code's document replaced. Each new app starts without oidc-provider's cache
// of documents, so it has to fetch again.
const realFetch = globalThis.fetch;
const realWarn = console.warn;
const realNow = Date.now;
let refreshToken = forOutage.refresh_token;
async function refreshWith(answer, now = realNow) {
  const server = (await createApp()).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const warnings = [];
  globalThis.fetch = (url, options) => String(url) === claudeCode ? answer(url, options) : realFetch(url, options);
  console.warn = (...args) => warnings.push(args.join(' '));
  Date.now = now;
  try {
    const result = await refreshAt(`http://127.0.0.1:${server.address().port}`, refreshToken);
    refreshToken = result.refresh_token ?? refreshToken;
    return { ...result, log: warnings.filter(w => w.includes(claudeCode)).join('\n') };
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
    Date.now = realNow;
    server.closeAllConnections();
    server.close();
  }
}
const unreachable = async () => { throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND claude.ai') }); };
const brokenOff = async () => new Response(new ReadableStream({
  start(controller) { controller.enqueue(new TextEncoder().encode('{')); controller.error(new Error('terminated')); },
}));
const never = await refreshWith(unreachable);
check('a document that was never fetched is refused, and logged',
  never.error === 'invalid_client' && never.log.includes('ENOTFOUND') && never.log.includes('no recent one'), JSON.stringify(never));
const reachable = await refreshWith(realFetch);
check('a refresh works with the document fetched', !!reachable.access_token && !reachable.log, JSON.stringify(reachable));
for (const [name, answer, logged] of [
  ['an unreachable site', unreachable, 'ENOTFOUND'],
  ['a 503', async () => new Response('down', { status: 503 }), 'status 503'],
  ['a connection that breaks off', brokenOff, 'terminated'],
]) {
  const result = await refreshWith(answer);
  check(`${name} does not end a sign-in, and is logged`,
    !!result.access_token && result.log.includes(logged) && result.log.includes('Using the one from'), JSON.stringify(result));
}
const stale = await refreshWith(unreachable, () => realNow() + 8 * 24 * 60 * 60 * 1000);
check('a document from over a week ago is not used', stale.error === 'invalid_client' && stale.log.includes('no recent one'),
  JSON.stringify(stale));
const gone = await refreshWith(async () => new Response(null, { status: 404 }));
check('a document that is gone is refused, and logged',
  gone.error === 'invalid_client' && gone.log.includes('status 404'), JSON.stringify(gone));
const afterGone = await refreshWith(unreachable);
check('and an outage does not bring it back', afterGone.error === 'invalid_client' && afterGone.log.includes('no recent one'),
  JSON.stringify(afterGone));

// The admin client
const admin = await getTokens({
  client_id: 'ideablade-docs-admin', redirect_uri: `${origin}/callback`, scope: 'docs.admin offline_access', resource: api,
}, { consent: false });
check('the admin client gets a token without consent', !!admin.access_token, JSON.stringify(admin));
const status = await fetch(`${api}/status`, { headers: { authorization: `Bearer ${admin.access_token}` } });
check('an admin token works at the API', status.ok, status.status);
check('an admin token is refused by MCP', (await callMcp(admin.access_token, 'tools/list')).response.status === 401);

// Signing out, as the admin client's Sign out button does: the page submits itself in a browser.
const signOutPage = await (await browse(
  `/connect/logout?client_id=ideablade-docs-admin&post_logout_redirect_uri=${encodeURIComponent(`${origin}/`)}`)).text();
const signedOut = await browse(formAction(signOutPage), { method: 'POST', body: hiddenFields(signOutPage) });
check('signing out returns to the admin client', signedOut.headers.get('location') === `${origin}/`,
  signedOut.headers.get('location'));
const afterSignOut = await follow(authorizeUrl({
  client_id: 'ideablade-docs-admin', redirect_uri: `${origin}/callback`, scope: 'docs.admin', resource: api,
}).url);
check('signing out ends the sign-in on the server',
  /name="Password"/.test(await afterSignOut.text()), afterSignOut.headers.get('location'));

console.log(failures === 0 ? '\nEverything passed.' : `\n${failures} check(s) failed.`);
await pool.end();
process.exitCode = failures === 0 ? 0 : 1;
