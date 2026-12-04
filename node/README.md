# Breeze docs MCP server (Node)

The [Breeze 3 documentation](https://breeze.github.io/breeze-client-v3/) for AI assistants such as Claude, through an MCP server with OAuth 2.1. A Node port of the .NET server in [breeze-docs-mcp](../breeze-docs-mcp), with the same API: the same admin client works with either, and MCP clients see the same tools. The search is better: LangChain's text splitter for the chunks, and Claude Haiku reranking the results.

```
Breeze site ──crawl──> Markdown ──split──> chunks ──Ollama──> PostgreSQL + pgvector
                                                                     │
Claude Code ──OAuth 2.1──> /mcp   search_docs, read_page, list_pages ┤── hybrid search ── Claude Haiku reranks
Admin client ──OAuth 2.1──> /api  ingestion, pages, search, users ───┘
```

| Part | Choice |
|---|---|
| Server | Node 26 running TypeScript directly, Express 5, the official MCP SDK |
| Store | PostgreSQL 18 with pgvector, in the .NET repo's Docker container (its own database, `breeze_docs_node`) |
| Embeddings | `qwen3-embedding:0.6b` on a local Ollama, 1024 dimensions, through LangChain |
| Chunks | LangChain's `RecursiveCharacterTextSplitter` for Markdown, 1500 characters with 200 overlap |
| Reranking | Claude Haiku 5.5 through the Anthropic SDK, about $0.001 and 1.1 seconds a search |
| Sign-in | [oidc-provider](https://github.com/panva/node-oidc-provider); the server is its own authorization server |
| Admin client | The .NET repo's Angular client, unchanged |

## Run it

You need Docker Desktop, [Ollama](https://ollama.com), and Node.js 26. Start Docker Desktop and Ollama first.

```powershell
ollama pull qwen3-embedding:0.6b
```

The database container comes from the .NET repo:

```powershell
docker compose -f ..\breeze-docs-mcp\compose.yaml up -d --wait
```

Reranking needs an Anthropic API key in `.env` in the repo root (it's gitignored). This asks for it without showing it:

```powershell
$k = Read-Host "Anthropic API key" -AsSecureString; "ANTHROPIC_API_KEY=$([Net.NetworkCredential]::new('', $k).Password)" | Set-Content -Encoding ascii .env
```

```powershell
npm install
```

```powershell
npm start
```

The server listens on http://localhost:5280, the .NET server's port, so only one of them can run at a time. It applies database migrations when it starts. The first administrator is `admin@breeze-docs.test` with the password `local-development-only`, created only when there are no users, for local development only.

Then start the admin client from the .NET repo (`npm start --prefix ..\breeze-docs-mcp\client`), open http://localhost:4300, and click **Update** to fill the store.

## Connect Claude Code

The same as for the .NET server:

```powershell
claude mcp add --transport http --scope user breeze-docs http://localhost:5280/mcp
```

Start a new session, run `/mcp`, choose `breeze-docs` and authenticate. The .NET repo's breeze-docs skill works unchanged.

## Search

Hybrid search finds candidates: vectors for meaning, PostgreSQL full-text search for exact API names, fused by reciprocal rank. Claude Haiku then reads the question with the best 20 candidates and puts them in order. If Ollama is away, search uses keywords only; if Claude is away, results stay in search order. Either way the result says so.

Each passage's URL ends in the anchor of the section it starts in (of level 3 or above: in the API reference, the member, such as `#savechanges`). `read_page` can return that section alone: for the median passage, about a tenth of what the whole page returns.

`npm run eval` measures this on 68 questions, each with the pages that answer it ([evals/questions.json](evals/questions.json); the first 24 are the .NET server's retrieval check). On all 68, counting a result when it's from a right page:

| Chunker | Hybrid: first / top 5 / MRR | With Haiku: first / top 5 / MRR |
|---|---|---|
| .NET's heading chunker (port) | 44 / 59 / 0.733 | 50 / 64 / 0.827 |
| heading, at most 1500 characters | 41 / 57 / 0.690 | 49 / 64 / 0.822 |
| **recursive-1500** (the default) | 44 / 57 / 0.729 | **55 / 64 / 0.871** |
| each heading section, 1000 characters | 35 / 53 / 0.601 | 51 / 62 / 0.826 |

Local cross-encoders (MiniLM, gte-modernbert, mxbai-base, bge-m3 through Transformers.js) are in the eval too. On the first 24 questions mxbai-base came close to Haiku (MRR 0.816 against 0.833), but took 20 seconds a search on a laptop CPU, against Haiku's 1.1 seconds. On this laptop's GPU through DirectML, they crashed Windows (see [src/config.ts](src/config.ts)).

The questions were written by someone who knew the docs, so they likely share its wording more than real questions would.

| Command | What it does |
|---|---|
| `npm run crawl` | Reads the site into the experiment tables |
| `npm run index [chunker ...]` | Splits and embeds the pages with each chunker |
| `npm run search -- "question" [--chunker c] [--method m] [--reranker r]` | One search |
| `npm run eval -- [--chunkers a,b] [--methods m,n] [--rerankers r,s] [--questions 1-24]` | The comparison above |

The experiments use their own tables (`pages`, `chunks`, `embeddings`), separate from the server's.

## Settings

Environment variables, or `.env`. In development everything has a default. With `NODE_ENV=production` there are no defaults: the server won't start without `PUBLIC_URL`, `DATABASE_URL` and, when there are no users yet, the first administrator.

| Setting | Value |
|---|---|
| `PUBLIC_URL` | The public origin, such as `https://docs.example.com`. It's the OAuth issuer, and tokens are tied to it. Default `http://localhost:5280`. |
| `PORT` | Where to listen, if not the port in `PUBLIC_URL`. |
| `DATABASE_URL` | PostgreSQL with pgvector. |
| `ADMIN_ORIGINS` | Where the admin client runs besides `PUBLIC_URL`, comma separated. Default `http://localhost:4300`, its dev server. |
| `FIRST_ADMIN_EMAIL`, `FIRST_ADMIN_PASSWORD` | Only for the first start. Remove them afterwards. |
| `ANTHROPIC_API_KEY` | For reranking with Claude. |
| `RERANK` | `claude-haiku` (default), a local reranker such as `mxbai-base`, or `none`. |
| `CHUNKER` | `recursive-1500` (default), `heading`, `heading-1500` or `section-1000`. A change re-splits every page at the next update. |
| `OLLAMA_URL` | Default `http://127.0.0.1:11434`. Keep Ollama on a private network: it has no sign-in. |
| `TRUST_PROXY` | The addresses of your reverse proxies. Without them, the server doesn't believe their HTTPS and client address headers. |
| `WWWROOT` | The built admin client, served at `PUBLIC_URL`. Default `wwwroot/`. |

The OAuth server's keys are made at the first start and kept in the database (`server_keys`), so they survive deployments.

## Differences from the .NET server

The admin client and MCP clients see the same API. Underneath:

- **Sign-in and consent** are pages at `/interaction/<id>`, oidc-provider's flow, instead of `/account/login` and a consent page at `/connect/authorize`. [scripts/oauth-check.mjs](scripts/oauth-check.mjs) is the .NET check, adapted to that flow.
- **Refresh tokens** are issued to every client, whether or not it asks for `offline_access`. oidc-provider drops that scope from requests without `prompt=consent`, an OpenID Connect rule, and the admin client doesn't send that prompt. Claude Code does, and its consent grants `offline_access` too.
- **Client ID Metadata Documents** use oidc-provider's own support, which is experimental (draft 03). A document whose redirect URIs are all on loopback counts as a native app, so any port works, as on the .NET server.
- **Access tokens are opaque** and stored, so revoking one, changing a password or deleting a user ends them at once.
- **Expired tokens and sessions are deleted** every hour.
- **Passwords** are hashed with scrypt, not ASP.NET Core Identity's PBKDF2, and the two servers have separate users.

## Checks

With the server running and the store filled (wait a minute between runs, or the rate limits make checks fail; the check needs internet access for Claude Code's metadata document):

```powershell
node scripts/oauth-check.mjs
```

```powershell
npm run typecheck
```

## Known gaps

- **One instance only.** Ingestion, rate limits and the metadata document cache are in memory.
- **Registered clients are never cleaned up.**
- **No self-service:** no sign-up, password reset by email, or multi-factor authentication.
- **No rate limit or budget on MCP searches.** Every search uses Ollama and, with reranking, Claude.
- **No automated tests** beyond the end-to-end check.
