# IdeaBlade docs

Gives AI assistants such as Claude the documentation of IdeaBlade's libraries, so that they can help build applications with them: the [Breeze 3 docs](https://breeze.github.io/breeze-client-v3/), the [IdeaBlade Validation docs](https://github.com/Breeze/ideablade-validation), and any other source an administrator adds, with the source code of the repositories that ask for it. It keeps them in a vector store and offers them through an MCP server with OAuth 2.1. An Angular admin client manages the sources and their ingestion.

```
VitePress site ─┐
GitHub Markdown ┼─crawl──> Markdown, code ──split──> chunks ──Ollama──> PostgreSQL + pgvector
GitHub code    ─┘                                                              │
Claude Code ──OAuth 2.1──> /mcp   search_docs, search_code, read_page, list_pages ┤── hybrid search ── Claude Haiku reranks (optional)
Admin client ──OAuth 2.1──> /api  sources, ingestion, pages, search, users
```

| Part | Choice |
|---|---|
| Server ([node/](node)) | Node 26 running TypeScript directly, Express 5, the official MCP SDK |
| Store | PostgreSQL 18 with pgvector, in Docker ([compose.yaml](compose.yaml)) |
| Embeddings | `qwen3-embedding:0.6b` on a local Ollama, 1024 dimensions, through LangChain: free, and nothing leaves the machine |
| Chunks | LangChain's `RecursiveCharacterTextSplitter` for Markdown, 1500 characters with 200 overlap |
| Reranking | Optional (`npm run start:rerank`): Claude Haiku 5.5 through the Anthropic SDK, about $0.001 and 1.1 seconds a search |
| Sign-in | [oidc-provider](https://github.com/panva/node-oidc-provider); the server is its own authorization server |
| Admin client ([client/](client)) | Angular 22, zoneless, with `oidc-client-ts` |

Claude can't make the embeddings: Anthropic has [no embedding model](https://platform.claude.com/docs/en/build-with-claude/embeddings). Claude is the assistant that uses the search results, and reranks them.

This repository started as two: an ASP.NET Core server with this admin client, and a Node port of that server with better search. They were combined in December 2026, and the .NET server was retired. Its code is in the history, up to the commit "Retire the .NET server".

## Run it

You need Docker Desktop, [Ollama](https://ollama.com), and Node.js 26. Start Docker Desktop and Ollama first. Run the commands in the repo root (with nvs, run `nvs use 26.13.1` first).

```powershell
ollama pull qwen3-embedding:0.6b
```

```powershell
docker compose up -d --wait
```

Reranking is optional and off by default. To use it, put an Anthropic API key in `node/.env` (it's gitignored). This asks for it without showing it:

```powershell
$k = Read-Host "Anthropic API key" -AsSecureString; "ANTHROPIC_API_KEY=$([Net.NetworkCredential]::new('', $k).Password)" | Set-Content -Encoding ascii node/.env
```

```powershell
npm ci --prefix node
```

```powershell
npm start --prefix node
```

That starts the server without reranking. `npm run start:rerank --prefix node` starts it with Claude Haiku reranking the search results, which needs the API key.

The server listens on http://localhost:5280 and applies database migrations when it starts. The first administrator is `admin@ideablade-docs.test` with the password `local-development-only`, created only when there are no users, for local development only.

The admin client, in a second terminal:

```powershell
npm ci --prefix client
```

```powershell
npm start --prefix client
```

Open http://localhost:4300, add a source (see [Sources](#sources)), and click **Update** on its Ingestion tab. Or build the client once with `npm run build --prefix client`: the server then serves it at http://localhost:5280.

`docker compose stop` stops the database and keeps its data. `docker compose down -v` deletes the data.

## Connect Claude Code

With the server running:

```powershell
claude mcp add --transport http --scope user ideablade-docs http://localhost:5280/mcp
```

Start a new session, run `/mcp`, choose `ideablade-docs` and authenticate. Any user may connect, not only administrators. `--scope user` makes it available in every project, not only in the current folder.

The [ideablade-docs skill](.claude/skills/ideablade-docs/SKILL.md) tells Claude to use these tools for anything about Breeze, IdeaBlade Validation or the TempHire sample apps, before their code. In this repo, Claude Code finds it by itself. For another project, copy the `.claude/skills/ideablade-docs` folder to the same place there; for all your projects, to `~/.claude/skills/`. The skill expects the MCP server to be called `ideablade-docs`, because that's part of the tools' names. After adding a source for another library, add that library to the skill's description, so that Claude knows to look it up.

Claude on the web and the custom connectors in Claude Desktop connect from Anthropic's cloud, so they can't reach `localhost`. They need the server to be hosted.

| Tool | What it does |
|---|---|
| `search_docs` | Finds passages for a question or an API name, in every source or in one. Each passage says its source. Docs only, never code. |
| `search_code` | Finds passages of the code, in the sources that include it, each with its file and lines (`client/src/main.ts#L10-L40`). |
| `read_page` | Returns a page as Markdown, or one section of it, in parts if it's long. A section is named by the anchor in a search result's URL (`api/classes/EntityManager#savechanges`) or by its heading (`saveChanges()`). For a code file, the whole file or some lines (`L10-L40`). Needs the source when the path is in more than one, such as `home`. |
| `list_pages` | Lists the pages and their paths, by source; with `files`, the code files. |

When a client connects, the server's instructions list the sources, each with its description, and say which include their code. The docs come first: `search_code` is for what they don't answer, so a search for a feature finds the guide before the code.

## Sources

Each source has a name, the URL its crawl starts from, and optionally a description for assistants. The left side of the admin client lists them; each has its own **Ingestion**, **Pages**, **Search** and **Settings**. **Search all sources** searches as an assistant does when it names no source.

The URL decides how a source is read:

| URL | Read as |
|---|---|
| `https://github.com/owner/repo/blob/main/README.md` (any Markdown file), or `https://github.com/owner/repo` for the README of the default branch | **Markdown on GitHub.** The crawl follows links to other Markdown files in the same repository and branch, in the starting file's folder or below; a link to a folder reads its README.md. Files come from raw.githubusercontent.com, so the repository must be public. Pages link to the files on github.com, with GitHub's anchors. |
| Any other `https://` address | **A VitePress site**, starting from that page. The crawl follows links to pages in its folder or below. The site's API reference can be generated at build time and missing from the repository, so the published site is what's read. |

- **The name is what assistants pass** as `source`, so keep it short and recognizable (`Breeze 3`). Names are unique without regard to case.
- **The description is what assistants are told** about the source when they connect: what the library is, and what to keep in mind (Breeze 3's says that it differs from Breeze 2.x).
- **A page that nothing links to isn't found.** Neither kind reads a sitemap or lists a repository, for the docs.
- **A GitHub source can include its code** (**Include the code** in its settings). Each run then also downloads the repository's archive once and reads every code file in the starting file's folder or below: TypeScript, JavaScript, C#, project files, HTML, CSS, JSON, SQL and scripts. Generated and vendored files are left out (`node_modules`, `dist`, `bin`, `obj`, `Migrations`, `wwwroot`, lock files, `.d.ts`, `*.Designer.cs`, minified files), and so are files over 200 KB. Code is split along the language's classes and functions, 1,500 characters at a time, and each chunk links to its lines on GitHub. Submodules aren't in GitHub's archives, so a repository that includes another (the TempHire clients include the server) gets only its own code. temphire.server's 106 files made 634 chunks, embedded in 3 minutes.
- **A branch with a slash in its name won't do** in a GitHub URL: the branch is one segment of the path.
- **Deleting a source** removes its pages and run history. A source with a queued or running run can't be deleted.
- **Changing the URL** takes effect at the next run. If most pages then look gone, the removal guard below asks for approval.

## Ingestion

| Run | What it does |
|---|---|
| Check for changes | Compares the source with the store and changes nothing. |
| Update | Stores what's new or changed, and removes what's gone. |
| Rebuild | Splits and embeds every page again. |

Each source's **Ingestion** tab starts and cancels its runs, shows their progress and what changed, and schedules its updates. The schedule only works while the server is running, and counts from the source's last update or rebuild, even a failed one. Runs happen one at a time across all sources, in the order they were queued; a source has at most one queued or running run.

- **Only real changes count.** "Defined in" links on the Breeze site contain the commit it was built from, so every publish would change every API page; the extractor leaves them out. When a page does change, its unchanged chunks keep their vectors, and so does text that appears in another source. An update without changes took 7 seconds for Breeze 3's 188 pages and under a second for IdeaBlade Validation's 11 files.
- **A run changes everything or nothing.** Pages are read and embedded first, then stored in one transaction. If a page can't be read (other than a 404), or embedding fails, the store stays as it was.
- **Many missing pages need approval.** An update or rebuild that would remove more than 20% of a source's pages stops, because a half-published site looks the same as one with deleted pages. If they really are gone, click **Remove the pages** on the failed run.
- **Embedding takes time:** the first update took about 6 minutes for Breeze 3 (1,347 chunks) and a minute for IdeaBlade Validation (198), on a laptop with a GTX 1650.

## Search

Hybrid search finds candidates: vectors for meaning, PostgreSQL full-text search for exact API names, fused by reciprocal rank. Claude Haiku then reads the question with the best 20 candidates and puts them in order. If Ollama is away, search uses keywords only; if Claude is away, results stay in search order. Either way the result says so. Measurements, the experiments behind these choices, and the commands to repeat them are in [node/README.md](node/README.md#search-quality).

Each passage's URL ends in the anchor of the section it starts in (of level 3 or above: in the Breeze API reference, the member, such as `#savechanges`). `read_page` can return that section alone: for the median passage, about a tenth of what the whole page returns.

## Security

The server follows the authorization part of the [MCP specification of 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization):

- **Flow:** authorization code with PKCE, S256 only. Access tokens are opaque and stored, so revoking one, changing a password or deleting a user ends them at once. Refresh tokens are replaced at each use.
- **Discovery:** Protected Resource Metadata, authorization server metadata, and the `iss` parameter in responses.
- **One resource per token:** a token for `/mcp` is refused at `/api`, and the other way round. MCP clients can't get a token for the API. The API needs an administrator as well, and neither accepts the sign-in cookie.
- **Client registration:** Client ID Metadata Documents (oidc-provider's experimental support; a document whose redirect URIs are all on loopback counts as a native app, so any port works), and Dynamic Client Registration for older clients, which MCP has deprecated.
- **Consent is asked for every time.** Any program on a computer can use the id of a client that redirects to `localhost`, so a remembered consent could give it a token unnoticed. The page shows where the client redirects to, and warns when that's this computer.
- **Accounts:** only administrators create them. Five wrong passwords lock an account for five minutes. Passwords are hashed with scrypt. Sign-in, authorization and registration are rate limited by IP address.
- **Crawling** follows only `https://` addresses an administrator entered, and links within them.

## Known gaps

- **One instance only.** The running ingestion's cancellation, rate limits and the metadata document cache are in memory.
- **Registered clients are never cleaned up.**
- **No self-service:** no sign-up, password reset by email, or multi-factor authentication.
- **No rate limit or budget on MCP searches.** Every search uses Ollama and, with reranking, Claude.
- **Private GitHub repositories** can't be read: there is no token setting.
- **Nothing is deployed,** and a hosted setup hasn't been tested. [node/README.md](node/README.md#settings) lists the settings it needs.
