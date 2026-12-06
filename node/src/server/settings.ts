// The server's settings, from environment variables (and .env). In development everything has a
// default, as in the .NET server's appsettings.Development.json. In production (NODE_ENV=production)
// nothing does: a missing setting stops the server at startup, naming the variable.

import { getChunker } from '../chunkers/index.ts';
import { getReranker } from '../rerank.ts';

export const isProduction = process.env.NODE_ENV === 'production';

function setting(name: string, development: string): string;
function setting(name: string, development: string | undefined): string | undefined;
function setting(name: string, development: string | undefined) {
  const value = process.env[name];
  if (value !== undefined && value !== '') return value;
  if (!isProduction) return development;
  return undefined;
}

function required(name: string, development: string): string {
  const value = setting(name, development);
  if (value === undefined) throw new Error(`Set ${name}: it has no default in production.`);
  return value;
}

/** An origin such as https://docs.example.com; https except on localhost. Never taken from a request. */
function parseOrigin(value: string): URL {
  const url = URL.parse(value);
  if (!url || url.pathname !== '/' || url.search || url.hash || url.username)
    throw new Error(`PUBLIC_URL must be an origin, such as https://docs.example.com. Found: ${value}`);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    throw new Error('PUBLIC_URL must use https, except on localhost.');
  return url;
}

const publicUrl = parseOrigin(required('PUBLIC_URL', 'http://localhost:5280'));
const origin = publicUrl.origin;
// No reranking by default. `npm run start:rerank` (the --rerank flag) turns it on, with Claude Haiku
// unless RERANK names another reranker: in the eval Haiku ranked best, adding about 1.1 seconds a
// search (20 passages) and about $0.001.
const rerankFlag = process.argv.includes('--rerank');
const rerankSetting = (process.env.RERANK || 'none').trim();
const rerank = rerankFlag && rerankSetting === 'none' ? 'claude-haiku' : rerankSetting;
// recursive-1500 ranked best with reranking: 55 of 68 first, MRR 0.871 (heading: 50, 0.827).
const chunker = setting('CHUNKER', 'recursive-1500') ?? 'recursive-1500';
const storeSnapshotUrl =
  process.env.STORE_SNAPSHOT_URL?.trim() ||
  'https://github.com/Breeze/ideablade-docs/releases/download/store-snapshot/store.jsonl.gz';
if (storeSnapshotUrl !== 'none' && !URL.canParse(storeSnapshotUrl))
  throw new Error(`STORE_SNAPSHOT_URL must be a URL, or none. Found: ${storeSnapshotUrl}`);

export const settings = {
  /** With a trailing slash. Clients compare it as a string, so it's used unchanged everywhere. */
  issuer: publicUrl.href,
  origin,
  port: Number(setting('PORT', publicUrl.port || '5280') ?? 5280),
  /** Where the admin client may run besides the server itself: its dev server. */
  adminOrigins: (setting('ADMIN_ORIGINS', 'http://localhost:4300') ?? '').split(',').map((o) => o.trim()).filter(Boolean),
  /** The audience of an MCP token. Must be exactly the address clients use. */
  mcpResource: `${origin}/mcp`,
  apiResource: `${origin}/api`,
  resourceMetadata: `${origin}/.well-known/oauth-protected-resource/mcp`,

  /** Only used when there are no users yet. Remove them after the first start. */
  firstAdmin: {
    email: setting('FIRST_ADMIN_EMAIL', 'admin@ideablade-docs.test'),
    password: setting('FIRST_ADMIN_PASSWORD', 'local-development-only'),
  },
  /**
   * Express's "trust proxy": the addresses of reverse proxies whose X-Forwarded-For and
   * X-Forwarded-Proto are believed, comma separated. Nobody's by default.
   */
  trustProxy: setting('TRUST_PROXY', undefined),

  /** Which chunker the store uses. A change takes effect at the next update, which re-splits every page. */
  chunker: getChunker(chunker),
  /**
   * RERANK: a reranker name (claude-haiku; mxbai-base and the other local ones), or none (the
   * default). The --rerank flag (npm run start:rerank) means claude-haiku unless RERANK names
   * another. Claude needs ANTHROPIC_API_KEY, sends each question and its candidate passages to
   * Anthropic, and costs about $0.001 a search.
   */
  reranker: rerank === 'none' ? undefined : getReranker(rerank),
  /**
   * An update that would remove a larger share of the stored pages stops and asks for approval: a
   * half-published site looks just like one whose pages were deleted.
   */
  maxRemovedFraction: 0.2,
  /**
   * Where a new database downloads the store snapshot from when node/snapshot has none: this
   * repository's store-snapshot release by default, in production too. none turns it off.
   */
  storeSnapshotUrl: storeSnapshotUrl === 'none' ? undefined : storeSnapshotUrl,
} as const;
