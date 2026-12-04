# Breeze docs MCP server

Gives AI assistants such as Claude the [Breeze 3 documentation](https://breeze.github.io/breeze-client-v3/), so that they can help build applications with Breeze 3. It keeps the guides and the API reference in a vector store, and offers them through an MCP server with OAuth 2.1. An Angular client manages the ingestion.

```
Breeze site ──crawl──> Markdown ──split──> chunks ──Ollama──> PostgreSQL + pgvector
                                                                     │
Claude Code ──OAuth 2.1──> /mcp   search_docs, read_page, list_pages ┤
Admin client ──OAuth 2.1──> /api  ingestion, pages, search, users ───┘
```

| Part | Choice |
|---|---|
| Server | ASP.NET Core on .NET 10, the MCP C# SDK |
| Store | PostgreSQL 18 with pgvector, in Docker |
| Embeddings | `qwen3-embedding:0.6b` on a local Ollama, 1024 dimensions: free, no API key, and nothing leaves the machine. Called through OllamaSharp and .NET's `IEmbeddingGenerator` |
| Ingestion | AngleSharp reads the HTML, ReverseMarkdown converts it, and Microsoft.Extensions.Http.Resilience retries requests. The crawler, the chunker and the updates are this project's own (see [Why not an ingestion library?](#why-not-an-ingestion-library)) |
| Sign-in | OpenIddict with ASP.NET Core Identity; the server is its own authorization server |
| Admin client | Angular 22, zoneless, with `oidc-client-ts` |

Claude can't make the embeddings: Anthropic has [no embedding model](https://platform.claude.com/docs/en/build-with-claude/embeddings). Claude is the assistant that uses the search results.

## Run it

You need Docker Desktop, [Ollama](https://ollama.com), Node.js 26, the .NET 10 runtime, and a .NET SDK of version 10 or later. Start Docker Desktop and Ollama first. Run each command in the repo root.

```powershell
ollama pull qwen3-embedding:0.6b
```

```powershell
docker compose up -d --wait
```

```powershell
dotnet run --project src/BreezeDocs.Server
```

The server listens on http://localhost:5280. It applies database migrations when it starts. In a second terminal (with nvs, run `nvs use 26.13.1` first):

```powershell
npm install --prefix client
```

```powershell
npm start --prefix client
```

Open http://localhost:4300. The first administrator is in [appsettings.Development.json](src/BreezeDocs.Server/appsettings.Development.json), under `FirstAdmin`. It's created only when there are no users, and is for local development only. Then click **Update** to fill the store. The first time took 6 minutes on a laptop with a GTX 1650.

`docker compose stop` stops the database and keeps its data. `docker compose down -v` deletes the data.

## Connect Claude Code

With the server running:

```powershell
claude mcp add --transport http --scope user breeze-docs http://localhost:5280/mcp
```

Start a new session, run `/mcp`, choose `breeze-docs` and authenticate. Any user may connect, not only administrators. `--scope user` makes it available in every project, not only in the current folder.

The [breeze-docs skill](.claude/skills/breeze-docs/SKILL.md) tells Claude to use these tools for anything about Breeze. In this repo, Claude Code finds it by itself. For another project, copy the `.claude/skills/breeze-docs` folder to the same place there. To use it in all your projects, copy it to `~/.claude/skills/`. The skill expects the MCP server to be called `breeze-docs`, because that's part of the tools' names. If yours has another name or address, change it in the skill.

Claude on the web and the custom connectors in Claude Desktop connect from Anthropic's cloud, so they can't reach `localhost`. They need the server to be hosted (see [Hosting](#hosting)).

| Tool | What it does |
|---|---|
| `search_docs` | Finds passages for a question or an API name. Optionally only in one section. |
| `read_page` | Returns a page as Markdown, or one section of it, in parts if it's long. A section is named by the anchor in a search result's URL (`api/classes/EntityManager#savechanges`) or by its heading (`saveChanges()`). |
| `list_pages` | Lists the pages and their paths. |

## Ingestion

| Run | What it does |
|---|---|
| Check for changes | Compares the site with the store and changes nothing. |
| Update | Stores what's new or changed, and removes what's gone. |
| Rebuild | Splits and embeds every page again. |

The **Ingestion** screen starts and cancels runs, shows their progress and what changed, and can schedule updates. The schedule only works while the server is running. One run is active at a time.

- **It reads the published site, not the Git repository.** The API reference is generated when the site is built and isn't in the repository. The site has no sitemap, so the crawler follows links from the home page. A page that nothing links to isn't found.
- **Only real changes count.** "Defined in" links contain the commit the site was built from, so every publish changes every API page. [HtmlToMarkdown.cs](src/BreezeDocs.Server/Ingestion/HtmlToMarkdown.cs) leaves them out. When a page does change, its unchanged chunks keep their vectors. An update without changes takes about 4 seconds.
- **A run changes everything or nothing.** Pages are read and embedded first, then stored in one transaction. If a page can't be read (other than a 404), or embedding fails, the store stays as it was.
- **Many missing pages need approval.** An update or rebuild that would remove more than 20% of the pages stops, because a half-published site looks the same as one with deleted pages. If they really are gone, click **Remove the pages** on the failed run.
- **After changing the HTML conversion, the extractor or the chunker, or updating ReverseMarkdown,** increase `PipelineVersion` in [PageExtractor.cs](src/BreezeDocs.Server/Ingestion/PageExtractor.cs). The next update then processes every page again, but only embeds chunks whose text is different.
- **After changing the model** (`Embeddings:Model`), run an update, which embeds everything again. Until then, old chunks are only found by keyword. The model must be able to return 1024 dimensions; another size needs a migration. Set `Embeddings:QueryPrefix` to what the new model expects. To use another service instead of Ollama, register its `IEmbeddingGenerator` in [HttpSetup.cs](src/BreezeDocs.Server/HttpSetup.cs). Also change what [EmbeddingClient.cs](src/BreezeDocs.Server/Embeddings/EmbeddingClient.cs) says about Ollama: the model id, the error messages and the `truncate` option.

### Why not an ingestion library?

In November 2026, Microsoft.Extensions.DataIngestion was still a preview. Going by its source on the `main` branch at the time:

- `HeaderChunker` starts a new chunk at every heading, which separates a method from its parameters and return value. It can also split a code block to fill up a chunk, without repeating the code fences.
- `VectorStoreWriter` replaces one document at a time, chunk by chunk. It doesn't skip unchanged text, remove pages that are gone from the site, or store a whole run in one transaction.

Its chunkers are worth another look once it's stable: compare them with this one using the retrieval check below.

## Search

Search combines two rankings with reciprocal rank fusion. Vectors find passages with the same meaning; PostgreSQL full-text search finds exact API names. If Ollama isn't available, search uses keywords only and says so. There's deliberately no approximate vector index: scanning this few rows is fast, and exact.

[scripts/retrieval-check.mjs](scripts/retrieval-check.mjs) asks 24 questions and checks whether a page that answers each is in the first five results. In an experiment with the 1,388 chunks stored at the time:

| Search | Found | Mean reciprocal rank |
|---|---|---|
| Keywords only | 18 of 24 | 0.59 |
| Vectors only | 20 of 24 | 0.70 |
| Both | 21 of 24 | 0.71 |

Leaving the "See also" lists out of the chunks later gave 21 of 24 and 0.73. The check fails below 21. That is **a baseline, not a quality target**, and 24 questions are a small sample. The three misses are about installing Breeze, undoing edits, and keeping unsaved changes in local storage. Changing the weights of the two rankings didn't find them. A better embedding model is the first thing to try.

## Security

The server follows the authorization part of the [MCP specification of 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization):

- **Flow:** authorization code with PKCE, S256 only. Access tokens last 30 minutes. Refresh tokens last 14 days and are replaced at each use. A revoked token stops working at once.
- **Discovery:** Protected Resource Metadata, authorization server metadata, and the `iss` parameter in responses.
- **One resource per token:** a token for `/mcp` is refused at `/api`, and the other way round. MCP clients can't get a token for the API. The API needs the Admin role as well, and neither accepts the sign-in cookie.
- **Client registration:** Client ID Metadata Documents, which OpenIddict doesn't support itself ([ClientMetadataDocuments.cs](src/BreezeDocs.Server/Auth/ClientMetadataDocuments.cs)). Dynamic Client Registration, which MCP has deprecated, is there for older clients.
- **Fetching a metadata document** means requesting an address a stranger chose. The server connects only to public IP addresses, and to the very address it checked. It uses HTTPS on the default port, follows no redirects, and limits size and time ([PublicHttpHandler.cs](src/BreezeDocs.Server/Auth/PublicHttpHandler.cs)).
- **Consent is asked for every time.** Any program on a computer can use the id of a client that redirects to `localhost`, so a remembered consent could give it a token unnoticed. The page shows where the client redirects to, and warns when that's this computer.
- **Accounts:** only administrators create them. Five wrong passwords lock an account for five minutes. Setting a password, or deleting a user, revokes the user's tokens. Sign-in, authorization and registration are rate limited by IP address.

## Tests

The server tests need Docker. They start their own PostgreSQL, with a fake site and a fake Ollama, so they don't touch your store:

```powershell
dotnet test --solution BreezeDocs.slnx
```

```powershell
npm test --prefix client -- --watch=false
```

Two checks need the server running in Development. The retrieval check also needs Ollama and a filled store, and so do the tool calls in the OAuth check. The OAuth check needs internet access, because it signs in with Claude Code's own published metadata document. Wait a minute between runs, or the rate limits make checks fail. Each run of the OAuth check leaves a client named "OAuth check" in the database.

```powershell
node scripts/oauth-check.mjs
```

```powershell
node scripts/retrieval-check.mjs
```

## Hosting

Nothing is deployed, and a hosted setup hasn't been tested. Outside Development there are no default settings. The server won't start without a valid `PublicUrl`, the certificates, a database, and, if there are no users yet, `FirstAdmin`. Supply these as environment variables (with `__` for `:`) or from a secret store:

| Setting | Value |
|---|---|
| `PublicUrl` | The public origin, such as `https://docs.example.com`. It's the OAuth issuer, and tokens are tied to it. |
| `ConnectionStrings:Docs` | A PostgreSQL database with pgvector. The first migration creates the extension, which can need extra rights. |
| `OAuth:SigningCertificate:Path`, `:Password` | A PFX file. Keep it across deployments; a new one makes existing tokens invalid. |
| `OAuth:EncryptionCertificate:Path`, `:Password` | Another PFX file, likewise. |
| `DataProtection:KeyPath` | A folder that survives deployments, for the keys that protect the sign-in cookie. Restrict who can read it. |
| `FirstAdmin:Email`, `:Password` | Only for the first start. Remove them afterwards. |
| `KnownProxies:0`, `:1`, ... | The IP addresses of your reverse proxies. Without them, the server doesn't believe their HTTPS and client address headers: OAuth requests fail, and all users share one rate limit. |
| `Embeddings:BaseUrl` | Where Ollama listens, with a trailing slash. Keep it on a private network: Ollama has no sign-in. |
| `AllowedHosts` | The public host name. |

Build the admin client into the server's `wwwroot` before publishing the server. The server then serves it at `PublicUrl`:

```powershell
npm run build --prefix client
```

```powershell
dotnet publish src/BreezeDocs.Server -c Release
```

Known gaps:

- **One instance only.** Ingestion, rate limits and the metadata document cache are in memory.
- **Registered clients and expired tokens are never cleaned up.**
- **No self-service:** there's no sign-up, password reset by email, or multi-factor authentication.
- **No rate limit on MCP searches.** Every search uses Ollama.
- **Migrations run at startup,** so the server's database account needs the rights to change tables.
