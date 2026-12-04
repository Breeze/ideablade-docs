// The HTTP server: OAuth, sign-in and consent, the admin API, MCP, and the built admin client.
// The same addresses as the .NET server, so the admin client and MCP clients work with either.

import { existsSync } from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { adminApi } from './api.ts';
import { mcpBearer, problem } from './auth/bearer.ts';
import { interactionRoutes } from './auth/interactions.ts';
import { checkRedirectUris, createProvider, isLoopbackRedirect, readScope, scopeFor } from './auth/provider.ts';
import { rateLimit } from './auth/rate-limit.ts';
import { handleMcp } from './mcp.ts';
import { settings } from './settings.ts';

/** The built admin client, if there is one: npm run build in the client, with its output here. */
const wwwroot = path.resolve(import.meta.dirname, '..', '..', process.env.WWWROOT ?? 'wwwroot');
const maxClientNameLength = 100;

export async function createApp(): Promise<express.Express> {
  const provider = await createProvider();
  const app = express();
  app.disable('x-powered-by');
  if (settings.trustProxy) app.set('trust proxy', settings.trustProxy.split(',').map((p) => p.trim()));

  app.use((_request, response, next) => {
    response.set({
      'Content-Security-Policy': "frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });

  // RFC 9728. Clients look under the MCP path first, then at the root.
  app.get(['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource'], (_request, response) => {
    response.json({
      resource: settings.mcpResource,
      authorization_servers: [settings.issuer],
      scopes_supported: [readScope],
      bearer_methods_supported: ['header'],
      resource_name: 'IdeaBlade documentation',
    });
  });

  // A request without a scope gets the one its kind of client is for, as on the .NET server.
  app.use((request, _response, next) => {
    if (request.path === '/connect/authorize' && request.method === 'GET' && !request.query.scope) {
      const url = new URL(request.url, settings.origin);
      url.searchParams.set('scope', scopeFor(String(request.query.client_id ?? '')));
      request.url = url.pathname + url.search;
    }
    next();
  });
  app.use('/connect/authorize', rateLimit('authorize', 30));
  // oidc-provider registers the client from the body checkRegistration rewrites. At the first
  // registration after a start it logs "already parsed request body detected ... resolving to use
  // req.body": that fallback is what this relies on, so the warning is expected.
  app.post('/connect/register', rateLimit('register', 10), express.json({ limit: '16kb' }), checkRegistration);
  app.post('/interaction/:uid/login', rateLimit('login', 10));
  app.use(interactionRoutes(provider));

  // The admin client's dev server runs on another origin.
  app.use('/api', (request, response, next) => {
    const origin = request.headers.origin;
    if (origin && settings.adminOrigins.includes(origin)) {
      response.set({ 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
      if (request.method === 'OPTIONS') {
        return void response
          .set({
            'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE',
            'Access-Control-Allow-Headers': request.headers['access-control-request-headers'] ?? '',
            'Access-Control-Max-Age': '600',
          })
          .status(204)
          .end();
      }
    }
    next();
  });
  app.use('/api', adminApi(provider));

  // Any request to MCP without a valid token gets the same 401, because that says where to sign
  // in: some clients start with a GET. Stateless, so only POST does anything.
  app.all(['/mcp', '/mcp/{*rest}'], express.json({ limit: '1mb' }), mcpBearer(provider), (request, response) => {
    if (request.path !== '/mcp' || request.method !== 'POST') return void response.status(405).set('Allow', 'POST').end();
    return handleMcp(request, response);
  });

  // oidc-provider: discovery, authorize, token, revoke, logout, registration, keys.
  const oidc = provider.callback();
  app.use((request, response, next) =>
    request.path.startsWith('/connect/') || request.path.startsWith('/.well-known/') ? oidc(request, response) : next(),
  );

  // Unknown addresses here must be a 404: OAuth clients try several, and would take the admin
  // client's index.html for an answer.
  app.use(['/api', '/account', '/interaction'], (_request, response) => void response.status(404).end());
  if (existsSync(path.join(wwwroot, 'index.html'))) {
    app.use(express.static(wwwroot, { index: 'index.html' }));
    app.get('/{*path}', (_request, response) => response.sendFile(path.join(wwwroot, 'index.html')));
  }

  app.use((error: Error & { status?: number; type?: string }, request: Request, response: Response, _next: NextFunction) => {
    // A body that isn't valid JSON, or is too large.
    if (error.status && error.status < 500) {
      return void response.status(error.status).json(problem(error.status, 'The request body could not be read.'));
    }
    console.error(`${request.method} ${request.path} failed:`, error);
    if (!response.headersSent) response.status(500).json({ status: 500, title: 'Internal Server Error' });
  });

  return app;
}

/**
 * Dynamic Client Registration accepts public clients with HTTPS or loopback redirects only, and
 * registers them all the same way: code flow with refresh tokens, for the MCP endpoint.
 */
function checkRegistration(request: Request, response: Response, next: NextFunction) {
  const body = request.body ?? {};
  const error = (code: string, description: string) =>
    void response.status(400).json({ error: code, error_description: description });

  const redirectUris = checkRedirectUris(body.redirect_uris);
  if (!redirectUris) return error('invalid_redirect_uri', 'redirect_uris must use https, or http on localhost.');
  if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== 'none')
    return error('invalid_client_metadata', 'Only public clients are supported: use token_endpoint_auth_method none.');

  const name = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim() : 'Unnamed client';
  request.body = {
    client_name: name.slice(0, maxClientNameLength),
    redirect_uris: redirectUris,
    // For a native client, any port on a registered loopback address works (RFC 8252, 7.3):
    // Claude Code picks a free port each time.
    application_type: redirectUris.some(isLoopbackRedirect) ? 'native' : 'web',
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
  };
  next();
}
