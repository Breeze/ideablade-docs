# IdeaBlade docs server

The server of [IdeaBlade docs](../README.md): OAuth, the admin API, the MCP endpoint, ingestion, and the retrieval experiments that chose its chunker and reranker. How to run it and what it does are in the [README at the root](../README.md); this one is the reference.

| Folder | What's in it |
|---|---|
| [src/server](src/server) | The HTTP server: [app.ts](src/server/app.ts) (routes), [api.ts](src/server/api.ts) (admin API), [mcp.ts](src/server/mcp.ts) (tools), [sources.ts](src/server/sources.ts), [ingestion.ts](src/server/ingestion.ts), [search.ts](src/server/search.ts), [schema.ts](src/server/schema.ts) (migrations), [auth/](src/server/auth) |
| [src/site](src/site) | Reading sources: [kinds.ts](src/site/kinds.ts) tells them apart by URL, [crawl.ts](src/site/crawl.ts) and [extract.ts](src/site/extract.ts) read VitePress sites, [github.ts](src/site/github.ts) reads Markdown on GitHub, [sections.ts](src/site/sections.ts) rebuilds each kind's anchors |
| [src/chunkers](src/chunkers) | The chunkers the experiments compare; the server uses one of them |
| [src/cli](src/cli), [evals](evals) | The retrieval experiments |
| [scripts](scripts) | End-to-end checks against a running server |

## Settings

Environment variables, or `.env` in this folder (gitignored). In development everything has a default. With `NODE_ENV=production` there are no defaults: the server won't start without `PUBLIC_URL`, `DATABASE_URL` and, when there are no users yet, the first administrator.

| Setting | Value |
|---|---|
| `PUBLIC_URL` | The public origin, such as `https://docs.example.com`. It's the OAuth issuer, and tokens are tied to it. Default `http://localhost:5280`. |
| `PORT` | Where to listen, if not the port in `PUBLIC_URL`. |
| `DATABASE_URL` | PostgreSQL with pgvector. Default: the database in [compose.yaml](../compose.yaml). The first migration creates the extension, which can need extra rights. |
| `ADMIN_ORIGINS` | Where the admin client runs besides `PUBLIC_URL`, comma separated. Default `http://localhost:4300`, its dev server. |
| `FIRST_ADMIN_EMAIL`, `FIRST_ADMIN_PASSWORD` | Only for the first start. Remove them afterwards. |
| `ANTHROPIC_API_KEY` | For reranking with Claude. |
| `RERANK` | `none` (default), `claude-haiku`, or a local reranker such as `mxbai-base`. `npm run start:rerank` starts the server with `claude-haiku`, unless `RERANK` names another. |
| `CHUNKER` | `recursive-1500` (default), `heading`, `heading-1500` or `section-1000`. A change re-splits every page at the next update. |
| `OLLAMA_URL` | Default `http://127.0.0.1:11434`. Keep Ollama on a private network: it has no sign-in. |
| `TRUST_PROXY` | The addresses of your reverse proxies. Without them, the server doesn't believe their HTTPS and client address headers. |
| `WWWROOT` | The built admin client, served at `PUBLIC_URL`. Default `wwwroot/`, where `npm run build --prefix ../client` puts it. |

The OAuth server's keys are made at the first start and kept in the database (`server_keys`), so they survive deployments.

Refresh tokens are issued to every client, whether or not it asks for `offline_access`: oidc-provider drops that scope from requests without `prompt=consent` (an OpenID Connect rule), and the admin client doesn't send that prompt. Claude Code does, and its consent grants `offline_access` too.

## Changing the pipeline

- **After changing the HTML conversion, an extractor, the GitHub reader or a chunker,** increase `pipelineVersion` in [ingestion.ts](src/server/ingestion.ts). The next update of each source then processes every page again, but only embeds chunks whose text is different.
- **Another kind of source** needs a crawler that returns pages divided into sections, a branch in [kinds.ts](src/site/kinds.ts) (and in its `CHECK` constraint, through a migration), and its way of making anchors in [sections.ts](src/site/sections.ts). The VitePress anchors were checked against all 5,853 on the Breeze 3 site, the GitHub ones against all 116 that GitHub renders for IdeaBlade Validation.
- **After changing the embedding model** (`embeddingModel` in [config.ts](src/config.ts)), run an update of every source, which embeds everything again. Until then, old chunks are only found by keyword. The model must return 1024 dimensions; another size needs a migration. Set `queryPrefix` to what the new model expects.

## Search quality

`npm run eval` measures retrieval on 68 questions about Breeze 3, each with the pages that answer it ([evals/questions.json](evals/questions.json)). On all 68, counting a result when it's from a right page:

| Chunker | Hybrid: first / top 5 / MRR | With Haiku: first / top 5 / MRR |
|---|---|---|
| A heading chunker (the retired .NET server's) | 44 / 59 / 0.733 | 50 / 64 / 0.827 |
| heading, at most 1500 characters | 41 / 57 / 0.690 | 49 / 64 / 0.822 |
| **recursive-1500** (the default) | 44 / 57 / 0.729 | **55 / 64 / 0.871** |
| each heading section, 1000 characters | 35 / 53 / 0.601 | 51 / 62 / 0.826 |

These were measured with a query instruction that named Breeze. With several libraries it now says "a software library". Measured again with it for the default chunker (December 2026), with the 6 passages `search_docs` returns by default, and 10:

| recursive-1500 | First | Top 5 | Top 6 | Top 10 | MRR | Time per search |
|---|---|---|---|---|---|---|
| Hybrid | 43 | 57 | 57 | 59 | 0.722 | 164 ms |
| With Haiku | 56 | 64 | 66 | 66 | 0.876 | 1158 ms |

Without reranking, 11 of the 68 questions get no passage from a right page in the first 6, and returning 10 only finds 2 of them: the others are further down. Haiku, reading 20 candidates, moves most of them to first or second. That's why `npm run start:rerank` is worth its second wherever there is an API key; `npm start` leaves reranking off for development without one.

Local cross-encoders (MiniLM, gte-modernbert, mxbai-base, bge-m3 through Transformers.js) are in the eval too. On the first 24 questions mxbai-base came close to Haiku (MRR 0.816 against 0.833), but took 20 seconds a search on a laptop CPU, against Haiku's 1.1 seconds. On this laptop's GPU through DirectML, they crashed Windows (see [src/config.ts](src/config.ts)).

The questions were written by someone who knew the docs, so they likely share its wording more than real questions would. There are no questions about IdeaBlade Validation yet.

| Command | What it does |
|---|---|
| `npm run crawl [-- --url <url>]` | Reads a source (by default the Breeze 3 site) into the experiment tables |
| `npm run index [chunker ...]` | Splits and embeds the pages with each chunker |
| `npm run search -- "question" [--chunker c] [--method m] [--reranker r]` | One search |
| `npm run eval -- [--chunkers a,b] [--methods m,n] [--rerankers r,s] [--questions 1-24]` | The comparison above |

The experiments use their own tables (`pages`, `chunks`, `embeddings`), separate from the server's.

## Checks

With the server running in development and the store filled. Wait a minute between runs, or the rate limits make checks fail. Each run leaves a registered client in the database.

```powershell
node scripts/oauth-check.mjs
```

Sign-in from discovery to tool calls, and above all what must be refused. It needs internet access, because it signs in with Claude Code's own published metadata document, and a Breeze 3 source with pages.

```powershell
node scripts/sources-check.mjs
```

The sources: what the admin API refuses, runs per source, the queue across sources, the schedule, and the MCP tools across sources. It adds and ingests the IdeaBlade Validation source if there isn't one.

```powershell
npm run typecheck
```

There are no unit tests for the server; the admin client's are `npm test --prefix ../client`.
