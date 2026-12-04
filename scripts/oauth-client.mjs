// A small OAuth and MCP client for the checks in this folder. It signs in with the development
// account, so it only works against a server running in Development.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const settings = JSON.parse(readFileSync(
  new URL('../src/BreezeDocs.Server/appsettings.Development.json', import.meta.url), 'utf8'));
// PUBLIC_URL overrides it, for a server started on another address.
export const origin = process.env.PUBLIC_URL?.replace(/\/$/, '') ?? settings.PublicUrl;
export const mcp = `${origin}/mcp`;
export const api = `${origin}/api`;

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

export async function signIn(returnUrl) {
  const loginUrl = (await browse(returnUrl)).headers.get('location');
  const fields = hiddenFields(await (await browse(loginUrl)).text());
  fields.set('Email', settings.FirstAdmin.Email);
  fields.set('Password', settings.FirstAdmin.Password);
  return browse(loginUrl, { method: 'POST', body: fields });
}

export const post = (path, body) => fetch(origin + path, { method: 'POST', body: new URLSearchParams(body) });

/** Goes through consent, and returns the tokens. */
export async function getTokens(parameters, { consent = true } = {}) {
  const { url, verifier } = authorizeUrl(parameters);
  let response = await browse(url);
  if (consent) {
    const fields = hiddenFields(await response.text());
    fields.set('consent', 'allow');
    response = await browse('/connect/authorize', { method: 'POST', body: fields });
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
