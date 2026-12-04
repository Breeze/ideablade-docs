// A small OAuth and MCP client for the checks in this folder, from the retired .NET server. It signs
// in with the development account, so it only works against a server running in development.
// The sign-in goes through oidc-provider's redirects: /connect/authorize -> /interaction/<uid>
// (sign-in, then consent) -> back to /connect/authorize/<uid> -> the client's redirect URI.
import { createHash, randomBytes } from 'node:crypto';

export const origin = process.env.PUBLIC_URL?.replace(/\/$/, '') ?? 'http://localhost:5280';
export const mcp = `${origin}/mcp`;
export const api = `${origin}/api`;
export const admin = {
  email: process.env.FIRST_ADMIN_EMAIL ?? 'admin@ideablade-docs.test',
  password: process.env.FIRST_ADMIN_PASSWORD ?? 'local-development-only',
};

const cookies = new Map();
export async function browse(url, options = {}) {
  const response = await fetch(new URL(url, origin), {
    redirect: 'manual',
    ...options,
    headers: { ...options.headers, cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') },
  });
  for (const cookie of response.headers.getSetCookie()) {
    const [pair] = cookie.split(';');
    const at = pair.indexOf('=');
    cookies.set(pair.slice(0, at), pair.slice(at + 1));
  }
  return response;
}

/**
 * Follows redirects on this server. Stops at a page, at a redirect that leaves the server, or at
 * one to the admin client's callback (which is on the server's own origin).
 */
export async function follow(url, options = {}) {
  let response = await browse(url, options);
  for (let i = 0; i < 10; i++) {
    const location = response.headers.get('location');
    if (!location || response.status < 300 || response.status >= 400) return response;
    const next = new URL(location, origin);
    if (next.origin !== origin || next.pathname === '/callback') return response;
    response = await browse(next);
  }
  throw new Error('Too many redirects');
}

const decode = text => text.replaceAll('&amp;', '&').replaceAll('&quot;', '"')
  .replace(/&#x([0-9A-F]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)));

export function hiddenFields(html) {
  const fields = new URLSearchParams();
  for (const [tag] of html.matchAll(/<input[^>]*type="hidden"[^>]*>/g)) {
    const name = /name="([^"]*)"/.exec(tag)?.[1];
    if (name) fields.append(decode(name), decode(/value="([^"]*)"/.exec(tag)?.[1] ?? ''));
  }
  return fields;
}

export const formAction = html => decode(/<form[^>]*action="([^"]*)"/.exec(html)?.[1] ?? '');

export function authorizeUrl(parameters) {
  const verifier = randomBytes(32).toString('base64url');
  const url = new URL('/connect/authorize', origin);
  const all = {
    response_type: 'code',
    state: 'test-state',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    ...parameters,
  };
  for (const [key, value] of Object.entries(all)) if (value !== undefined) url.searchParams.set(key, value);
  return { url, verifier };
}

/** Starts the request, signs in on the page it leads to, and returns the answer to the sign-in. */
export async function signIn(requestUrl) {
  const page = await (await follow(requestUrl)).text();
  const fields = hiddenFields(page);
  fields.set('Email', admin.email);
  fields.set('Password', admin.password);
  const response = await browse(formAction(page), { method: 'POST', body: fields });
  // oidc-provider records the sign-in in the session when the browser comes back to
  // /connect/authorize/<uid>, as a browser does at once.
  const location = response.headers.get('location');
  if (location) await follow(location);
  return response;
}

export const post = (path, body) => fetch(origin + path, { method: 'POST', body: new URLSearchParams(body) });

/** Goes through consent if there is one, and returns the tokens. */
export async function getTokens(parameters, { consent = true } = {}) {
  const { url, verifier } = authorizeUrl(parameters);
  let response = await follow(url);
  if (consent && response.status === 200) {
    const page = await response.text();
    const fields = hiddenFields(page);
    fields.set('consent', 'allow');
    response = await follow(formAction(page), { method: 'POST', body: fields });
  }
  const callback = new URL(response.headers.get('location') ?? 'about:blank');
  const code = callback.searchParams.get('code');
  if (!code) return { error: `no code: ${response.status} ${callback}` };
  const exchange = {
    grant_type: 'authorization_code', code, code_verifier: verifier,
    client_id: parameters.client_id, redirect_uri: parameters.redirect_uri,
    ...(parameters.resource ? { resource: parameters.resource } : {}),
  };
  const tokens = await (await post('/connect/token', exchange)).json();
  return { ...tokens, callback, exchange };
}

export async function callMcp(token, method, params = {}) {
  const response = await fetch(mcp, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await response.text();
  const json = text.split('\n').find(line => line.startsWith('data:'))?.slice(5) ?? text;
  return { response, body: response.ok ? JSON.parse(json) : text };
}
