// Checks the whole sign-in from outside, as a client would: discovery, registration, consent,
// tokens, the MCP tools and the admin API, and above all what must be refused.
// The checks of the retired .NET server, through oidc-provider's sign-in and consent pages.
// Needs the server running in development. Usage: node scripts/oauth-check.mjs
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
check('read_page returns a page', textOf(await callTool('read_page', { path: 'guide/querying' })).includes('# Querying'));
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
for (const host of ['localhost', '127.0.0.1']) {
  const result = await getTokens({
    ...base, client_id: claudeCode, redirect_uri: `http://${host}:51234/callback`, prompt: 'consent',
  });
  check(`Claude Code's request works, on any ${host} port`,
    !!result.access_token && !!result.refresh_token && (await callMcp(result.access_token, 'tools/list')).response.ok,
    JSON.stringify(result));
}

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
process.exitCode = failures === 0 ? 0 : 1;
