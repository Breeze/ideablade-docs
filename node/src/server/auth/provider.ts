// The OAuth 2.1 authorization server, with oidc-provider. It follows the authorization part of
// the MCP specification (2026-07-28): authorization code with PKCE (S256 only), resource
// indicators, Client ID Metadata Documents, and Dynamic Client Registration for older clients.
//
// Two kinds of client:
//   the admin client  public, first party: docs.admin for /api, no consent screen
//   MCP clients       public, registered or described by a metadata document: docs.read for
//                     /mcp only, and the user is asked every time
//
// It's plain OAuth, not OpenID Connect: no ID tokens. The admin client asks /api/me who signed in.

import { generateKeyPairSync, randomBytes } from 'node:crypto';
import Provider, { errors, type Configuration, type KoaContextWithOIDC } from 'oidc-provider';
import { pool } from '../../db.ts';
import { settings } from '../settings.ts';
import { PostgresAdapter } from './adapter.ts';
import { findUser } from './users.ts';
import { page } from './pages.ts';

export const adminClientId = 'ideablade-docs-admin';
export const readScope = 'docs.read';
export const adminScope = 'docs.admin';
const maxRedirectUris = 10;

const isAdminClient = (clientId: string | undefined) => clientId === adminClientId;
const resourceFor = (clientId: string | undefined) => (isAdminClient(clientId) ? settings.apiResource : settings.mcpResource);
export const scopeFor = (clientId: string | undefined) => (isAdminClient(clientId) ? adminScope : readScope);

/** HTTPS, or HTTP on this machine. Null if any of them is something else. */
export function checkRedirectUris(values: unknown): string[] | null {
  if (!Array.isArray(values) || values.length === 0 || values.length > maxRedirectUris) return null;
  for (const value of values) {
    const uri = typeof value === 'string' ? URL.parse(value) : null;
    if (!uri || uri.hash || uri.username || uri.password) return null;
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(uri.hostname);
    if (!(uri.protocol === 'https:' || (uri.protocol === 'http:' && loopback))) return null;
  }
  return values as string[];
}

export const isLoopbackRedirect = (uri: string) =>
  ['localhost', '127.0.0.1', '[::1]'].includes(URL.parse(uri)?.hostname ?? '');

/** Keys made at the first start and kept in the database: new ones would sign everyone out. */
async function loadKeys(): Promise<{ cookies: string[]; jwks: { keys: object[] } }> {
  const read = async (name: string, create: () => unknown) => {
    await pool.query('INSERT INTO server_keys (name, value) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
      name,
      JSON.stringify(create()),
    ]);
    return (await pool.query('SELECT value FROM server_keys WHERE name = $1', [name])).rows[0].value;
  };
  const cookies = await read('cookies', () => [randomBytes(32).toString('base64url')]);
  // Signs nothing that leaves the server (tokens are opaque, and there are no ID tokens), but
  // oidc-provider wants one.
  const signing = await read('signing', () => ({
    ...generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'jwk' }),
    use: 'sig',
    alg: 'RS256',
  }));
  return { cookies, jwks: { keys: [signing] } };
}

export async function createProvider(): Promise<Provider> {
  const keys = await loadKeys();
  const adminOrigins = [...settings.adminOrigins, settings.origin];

  const configuration: Configuration = {
    adapter: PostgresAdapter,
    clients: [
      {
        client_id: adminClientId,
        client_name: 'IdeaBlade docs admin',
        application_type: 'web',
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        redirect_uris: adminOrigins.map((o) => `${o}/callback`),
        post_logout_redirect_uris: adminOrigins.map((o) => `${o}/`),
      },
    ],
    clientDefaults: {
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    // Only public clients: every client is a program on a user's computer or in a browser.
    clientAuthMethods: ['none'],
    responseTypes: ['code'],
    scopes: ['offline_access'],
    claims: {},
    cookies: {
      keys: keys.cookies,
      long: { signed: true, sameSite: 'lax' },
      short: { signed: true, sameSite: 'lax' },
    },
    jwks: keys.jwks as Configuration['jwks'],
    pkce: { required: () => true },
    routes: {
      authorization: '/connect/authorize',
      token: '/connect/token',
      revocation: '/connect/revoke',
      end_session: '/connect/logout',
      registration: '/connect/register',
      jwks: '/connect/jwks',
    },
    ttl: {
      AccessToken: 30 * 60,
      AuthorizationCode: 60,
      Interaction: 60 * 60,
      // The sign-in on this server, like the .NET server's cookie.
      Session: 8 * 60 * 60,
      Grant: 14 * 24 * 60 * 60,
      RefreshToken: 14 * 24 * 60 * 60,
    },
    // Replaced at each use. Using an old one again revokes everything issued with it, except in the
    // first minute (refreshTokenGraceSeconds in adapter.ts).
    rotateRefreshToken: true,
    /**
     * Every client here may use refresh tokens, and gets one. oidc-provider would require
     * offline_access, but it drops that scope from any request without prompt=consent (an OpenID
     * Connect rule it applies to plain OAuth too), and the admin client doesn't send that prompt.
     * (Claude Code does; see the consent route in interactions.ts.)
     */
    async issueRefreshToken(_ctx, client) {
      return client.grantTypeAllowed('refresh_token');
    },

    async findAccount(_ctx, id) {
      const user = await findUser(id);
      return user && { accountId: user.id, claims: async () => ({ sub: user.id }) };
    },

    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },

    /**
     * The admin client is part of this application, so it gets its grant without asking. Every
     * other client gets one only from a consent just given: a remembered consent would let any
     * program on the user's computer get a token unnoticed, using the id of a client that was
     * allowed before (RFC 8252, 8.6).
     */
    async loadExistingGrant(ctx) {
      const { client, session, result } = ctx.oidc;
      if (result?.consent?.grantId) return ctx.oidc.provider.Grant.find(result.consent.grantId);
      if (!client || !session?.accountId || !isAdminClient(client.clientId)) return undefined;

      const existing = session.grantIdFor(client.clientId);
      const grant = (existing && (await ctx.oidc.provider.Grant.find(existing))) ||
        new ctx.oidc.provider.Grant({ clientId: client.clientId, accountId: session.accountId });
      grant.addOIDCScope('offline_access');
      grant.addResourceScope(settings.apiResource, adminScope);
      await grant.save();
      return grant;
    },

    features: {
      devInteractions: { enabled: false },
      userinfo: { enabled: false },
      // Not offered by the .NET server, and the bearer check doesn't handle DPoP-bound tokens.
      pushedAuthorizationRequests: { enabled: false },
      dPoP: { enabled: false },
      revocation: { enabled: true },
      rpInitiatedLogout: {
        enabled: true,
        // No "do you want to sign out?" page: the admin client only comes here from its Sign out button.
        // logout=yes ends the sign-in on this server too; without it, oidc-provider only drops the
        // client's grant, and the admin client would be signed straight back in.
        async logoutSource(ctx, form) {
          const signOut = form.replace('</form>', '<input type="hidden" name="logout" value="yes"/></form>');
          ctx.body = page('Signing out', `<p>Signing out…</p>${signOut}<script>document.forms[0].submit()</script>`);
        },
        async postLogoutSuccessSource(ctx) {
          ctx.body = page('Signed out', '<h1>You are signed out</h1>');
        },
      },
      // Dynamic Client Registration (RFC 7591), which MCP has deprecated, for clients that don't
      // support metadata documents yet. Requests are checked and limited in app.ts first.
      registration: { enabled: true, initialAccessToken: false },
      clientIdMetadataDocument: {
        enabled: true,
        ack: 'draft-03',
        // oidc-provider only fetches from public addresses, follows no redirects, and limits size and time.
        async allowClient(_ctx, client) {
          return client.clientAuthMethod === 'none' && checkRedirectUris(client.redirectUris) !== null;
        },
      },
      resourceIndicators: {
        enabled: true,
        async defaultResource(ctx, client, oneOf) {
          return oneOf ?? resourceFor(client?.clientId);
        },
        // A refresh keeps the resource the grant was for.
        async useGrantedResource() {
          return true;
        },
        /**
         * One resource per kind of client: a token for /mcp is refused at /api, and the other way
         * round. A scope that belongs to the other resource is refused outright.
         */
        async getResourceServerInfo(ctx, resource, client) {
          if (resource !== resourceFor(client.clientId)) throw new errors.InvalidTarget();
          const scope = scopeFor(client.clientId);
          const requested = String(ctx.oidc.params?.scope ?? '').split(' ').filter(Boolean);
          const other = requested.find((s) => s !== scope && s !== 'offline_access');
          if (other) throw new errors.InvalidScope('requested scope is not allowed', other);
          return { scope, audience: resource, accessTokenTTL: 30 * 60, accessTokenFormat: 'opaque' };
        },
      },
    },

    fetch: fetchMetadataDocument,

    // The admin client's origins may call the token and revocation endpoints from the browser.
    clientBasedCORS(_ctx, origin) {
      return adminOrigins.includes(origin);
    },

    async renderError(ctx, out) {
      ctx.type = 'html';
      ctx.body = page(
        'Something went wrong',
        `<h1>Something went wrong</h1><p>${escapeHtml(String(out.error_description ?? out.error))}</p>`,
      );
    },
  };

  const provider = new Provider(settings.issuer, configuration);
  // The scopes clients can ask for. oidc-provider lists its own (openid, offline_access), not
  // the ones that belong to a resource.
  provider.use(async (ctx, next) => {
    await next();
    if (ctx.path.startsWith('/.well-known/') && ctx.body && typeof ctx.body === 'object')
      (ctx.body as Record<string, unknown>).scopes_supported = [readScope, adminScope, 'offline_access'];
  });
  provider.proxy = settings.trustProxy !== undefined;
  // Errors a client causes are its problem; log only the server's own.
  provider.on('server_error', (_ctx: KoaContextWithOIDC, error: Error) => console.error('OAuth server error:', error));
  return provider;
}

const maxDocumentBytes = 16 * 1024;
const maxKeptDocuments = 100;
/** Longer than a weekend asleep: a laptop that wakes up often has no network yet. */
const keepDocumentsFor = 7 * 24 * 60 * 60 * 1000;
/** The last good document of each client, by its URL; the one fetched longest ago comes first. */
const keptDocuments = new Map<string, { text: string; fetchedAt: number }>();

function keepDocument(url: string, text: string) {
  keptDocuments.delete(url);
  keptDocuments.set(url, { text, fetchedAt: Date.now() });
  if (keptDocuments.size > maxKeptDocuments) keptDocuments.delete(keptDocuments.keys().next().value!);
}

/** Logs why a document couldn't be fetched, and returns the kept one if there is one. */
function documentFromBefore(url: string, reason: string): Response | undefined {
  const kept = keptDocuments.get(url);
  const usable = kept && Date.now() - kept.fetchedAt < keepDocumentsFor ? kept : undefined;
  console.warn(
    `Client metadata document ${url.slice(0, 200)} could not be fetched: ${reason}. ` +
      (usable ? `Using the one from ${new Date(usable.fetchedAt).toISOString()}.` : 'There is no recent one to use instead.'),
  );
  // Cached briefly, so the real one is tried again soon.
  return usable && new Response(usable.text, { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=60' } });
}

/** "fetch failed" alone says nothing; the cause has the reason, such as ENOTFOUND. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as NodeJS.ErrnoException | undefined;
  return cause instanceof Error ? `${error.message} (${cause.message || cause.code || cause.name})` : error.message;
}

/**
 * oidc-provider's only outgoing request here is for client metadata documents. The options carry
 * its protection: a dispatcher that refuses special-use IP addresses, and a timeout.
 *
 * A document whose redirect URIs are all on this computer describes a native app, and gets any
 * port on them (RFC 8252, 7.3), as on the .NET server. Claude Code's lists http://localhost/callback
 * without saying so, and picks a free port each time.
 *
 * oidc-provider answers a failed fetch with invalid_client, which makes Claude Code drop its
 * sign-in. So when the client's site can't be reached or has a server error (5xx), the last good
 * document is used. Any other answer, such as a 404, counts: the client may have been withdrawn.
 */
async function fetchMetadataDocument(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  const chunks: Uint8Array[] = [];
  let response: Response;
  try {
    response = await fetch(input, init);
    if (response.status >= 500) {
      await response.body?.cancel();
      return documentFromBefore(url, `status ${response.status}`) ?? response;
    }
    if (!response.ok || !response.body) {
      // Withdrawn: a later outage must not bring it back.
      if (response.status === 404 || response.status === 410) keptDocuments.delete(url);
      console.warn(`Client metadata document ${url.slice(0, 200)} was refused: status ${response.status}.`);
      return response;
    }
    let size = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > maxDocumentBytes) {
        console.warn(`Client metadata document ${url.slice(0, 200)} was refused: over ${maxDocumentBytes} bytes.`);
        return new Response(null, { status: 413 });
      }
      chunks.push(chunk);
    }
  } catch (error) {
    const kept = documentFromBefore(url, describeError(error));
    if (kept) return kept;
    throw error;
  }
  const text = Buffer.concat(chunks).toString('utf8');
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    console.warn(`Client metadata document ${url.slice(0, 200)} was refused: not JSON.`);
    return new Response(text, { status: response.status, headers: response.headers });
  }
  if (document && typeof document === 'object' && !Array.isArray(document)) {
    const metadata = document as { application_type?: unknown; redirect_uris?: unknown };
    const uris = Array.isArray(metadata.redirect_uris) ? metadata.redirect_uris : [];
    if (metadata.application_type === undefined && uris.length > 0 && uris.every((u) => typeof u === 'string' && isLoopbackRedirect(u)))
      metadata.application_type = 'native';
  }
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  const result = JSON.stringify(document);
  // oidc-provider refuses a document that names another client, so that one isn't worth keeping.
  if ((document as { client_id?: unknown } | null)?.client_id === url) keepDocument(url, result);
  return new Response(result, { status: response.status, headers });
}

export const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
