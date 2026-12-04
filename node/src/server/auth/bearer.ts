// Checks the access token on /api and /mcp. Tokens are opaque and stored, so a revoked token, or
// one of a user whose password changed, stops working at once. A token only works for the
// resource it was issued for; a token for the other one counts as no token, so the answer is a 401.
// Only bearer tokens: a cookie would open these endpoints to cross-site requests.

import type { NextFunction, Request, Response } from 'express';
import type Provider from 'oidc-provider';
import { settings } from '../settings.ts';
import { findUser, type User } from './users.ts';
import { readScope } from './provider.ts';

export type Caller = { user: User; clientId: string; scopes: Set<string> };

declare module 'express-serve-static-core' {
  interface Request {
    caller?: Caller;
  }
}

async function authenticate(provider: Provider, request: Request, resource: string): Promise<Caller | null> {
  const match = /^Bearer ([\w.~+/-]+=*)$/.exec(request.headers.authorization ?? '');
  if (!match) return null;
  const token = await provider.AccessToken.find(match[1]!);
  if (!token || token.isExpired || token.aud !== resource || !token.accountId || !token.clientId) return null;
  const user = await findUser(token.accountId);
  if (!user) return null;
  return { user, clientId: token.clientId, scopes: new Set((token.scope ?? '').split(' ')) };
}

/** For /api: a token for the API with the scope, from a user who is still there. */
export function apiBearer(provider: Provider, scope: string) {
  return async (request: Request, response: Response, next: NextFunction) => {
    try {
      const caller = await authenticate(provider, request, settings.apiResource);
      if (!caller) return void response.status(401).set('WWW-Authenticate', 'Bearer').end();
      if (!caller.scopes.has(scope)) return void response.status(403).end();
      request.caller = caller;
      next();
    } catch (error) {
      next(error);
    }
  };
}

/** For /api routes that only administrators may call. The role is read now, not from the token. */
export function requireAdmin(request: Request, response: Response, next: NextFunction) {
  if (!request.caller?.user.isAdmin) return void response.status(403).json(problem(403, 'Only administrators can do this.'));
  next();
}

/**
 * For /mcp. A 401 says where to sign in and a 403 what is missing, as MCP requires, in one
 * header: some clients read only the first.
 */
export function mcpBearer(provider: Provider) {
  return async (request: Request, response: Response, next: NextFunction) => {
    const challenge = (error: string) =>
      `Bearer ${error}scope="${readScope}", resource_metadata="${settings.resourceMetadata}"`;
    try {
      const caller = await authenticate(provider, request, settings.mcpResource);
      if (!caller) {
        const error = request.headers.authorization ? 'error="invalid_token", ' : '';
        return void response.status(401).set('WWW-Authenticate', challenge(error)).end();
      }
      if (!caller.scopes.has(readScope))
        return void response.status(403).set('WWW-Authenticate', challenge('error="insufficient_scope", ')).end();
      request.caller = caller;
      next();
    } catch (error) {
      next(error);
    }
  };
}

/** RFC 9457 problem details, as ASP.NET Core sends them. The admin client shows `detail`. */
export function problem(status: number, detail: string) {
  const titles: Record<number, string> = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict' };
  return { type: `https://tools.ietf.org/html/rfc9110#section-15.${status < 500 ? 5 : 6}`, title: titles[status] ?? 'Error', status, detail };
}
