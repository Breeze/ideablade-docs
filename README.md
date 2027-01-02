# IdeaBlade docs

An MCP server that lets AI assistants such as Claude Code look up the documentation and source code of IdeaBlade's libraries while they help build applications with them. A Claude Code skill, installed from this repository's plugin marketplace, tells Claude to use it.

**It is meant to be self-hosted:** IdeaBlade doesn't host it at the moment. The [Docker container](#run-it-in-docker) has everything it needs (the server, PostgreSQL and the embedding model), to run on your own machine or on a server of your choosing. A [store snapshot](#store-snapshot) gets a new installation started, with every source ready to search, and from then on the sources update themselves once a week.

A new installation comes with these sources configured ([node/sources.json](node/sources.json)), and an administrator can add others:

| Source | What it has |
|---|---|
| [Breeze 3 Client (docs)](https://breeze.github.io/breeze-client-v3/) | The guides and the complete API reference of Breeze 3, the `breeze-client` npm package |
| [Breeze 3 Server (docs)](https://breeze.github.io/breeze-server-v3/) | The guide to the Breeze .NET server and its complete API reference |
| [breeze-client-v3](https://github.com/Breeze/breeze-client-v3) | Breeze 3's code and tests, release notes and the changes from 2.x |
| [breeze-server-v3](https://github.com/Breeze/breeze-server-v3) | The Breeze .NET server's code and tests, release notes and the changes from 7.x |
| [IdeaBlade Validation (docs)](https://breeze.github.io/ideablade-validation/) | The guides and the complete API reference of IdeaBlade Validation, for both the npm and the NuGet package |
| [IdeaBlade Validation](https://github.com/Breeze/ideablade-validation) | Its repository: the code and tests, and the guides' Markdown |
| [IdeaBlade Validation Editor](https://github.com/Breeze/ideablade-validation-editor) | The docs and code of the desktop editor for IdeaBlade Validation's metadata |
| [TempHire (Angular)](https://github.com/Breeze/temphire.angular), [TempHire (React)](https://github.com/Breeze/temphire.react), [TempHire (Server)](https://github.com/Breeze/temphire.server) | The sample app for these libraries, with its Angular and React clients and its .NET server: the docs and code |

## Contents

- [Why](#why)
- [How it works](#how-it-works)
- [Run the server](#run-the-server)
  - [Run it in Docker](#run-it-in-docker)
- [Connect Claude Code](#connect-claude-code)
  - [Add the MCP server](#add-the-mcp-server)
  - [Install the skill](#install-the-skill)
  - [The tools](#the-tools)
- [Manage the sources](#manage-the-sources)
  - [Sources](#sources)
  - [Ingestion](#ingestion)
  - [Store snapshot](#store-snapshot)
- [Search](#search)
  - [Search quality](#search-quality)
- [Settings](#settings)
- [Security](#security)
- [Development](#development)
  - [Where things are](#where-things-are)
  - [Changing the pipeline](#changing-the-pipeline)
  - [Retrieval experiments](#retrieval-experiments)
  - [Checks](#checks)
- [Known gaps](#known-gaps)
- [History](#history)
- [License](#license)

## Why

An assistant writing code with a library needs that library's current API, and has two ways of getting it. Both have a cost.

- **From memory.** Most of what a model remembers about Breeze describes versions 1.x and 2.x, whose API differs from Breeze 3. IdeaBlade Validation and TempHire are newer than what it remembers at all. So it writes code that looks right and doesn't compile, or compiles and does the wrong thing.
- **By reading.** It can fetch the docs pages, or read the libraries' code and type definitions in `node_modules`. That gets the right answer, but fills its context with text it mostly doesn't need: a Breeze API reference page runs to 60,000 characters and more, for the one method it was looking for.

This server gives it the right text, and little else:

- **Small passages, not whole pages.** A search returns the 6 best passages of at most 1,500 characters each, so about 9,000 characters at most, each with its source and a link. When the assistant needs more, it reads the section a passage came from, which for the median passage is a tenth of the whole page.
- **The context stays free for the task.** Every character of documentation in the context is one less for the application's own code, the conversation and the plan. Long contexts also make models worse at using what's in them ("context rot"), and fill up sooner, so the conversation gets compacted sooner and loses detail.
- **Lower cost.** Every token in the context is sent again with each request of the conversation. Passages instead of pages and source files keep that small. The embeddings are made on your own machine by Ollama, for free; the only paid part is the optional reranking, about $0.001 a search.
- **Current, and the same for everyone.** The docs are ingested from where they're published and updated on a schedule, so the assistant uses the version you ship, not the one it was trained on. The skill tells it to treat them as the source of truth, and to say where an answer came from.
- **Docs first, then code.** For a source that includes its code, such as the TempHire sample apps, the assistant can search the code too, and gets a few functions with their file and lines instead of opening whole files.

## How it works

```
VitePress site ─┐
GitHub Markdown ┼─crawl──> Markdown, code ──split──> chunks ──Ollama──> PostgreSQL + pgvector
GitHub code    ─┘                                                              │
Claude Code ──OAuth 2.1──> /mcp   search_docs, search_code, read_page, list_pages ┤── hybrid search ── Claude Haiku reranks (optional)
Admin client ──OAuth 2.1──> /api  sources, ingestion, pages, search, users
```

An administrator adds **sources** in the admin client: a docs site, or Markdown files on GitHub with or without the repository's code. The server reads each source, splits it into passages, embeds them with a local model and stores them in PostgreSQL. Assistants sign in with OAuth and search the passages through the MCP endpoint.

| Part | Choice |
|---|---|
| Server ([node/](node)) | Node 26 running TypeScript directly, Express 5, the official MCP SDK |
| Store | PostgreSQL 18 with pgvector, in Docker ([compose.yaml](compose.yaml)) |
| Embeddings | `qwen3-embedding:0.6b` on a local Ollama, 1024 dimensions, through LangChain: free, and nothing leaves the machine |
| Passages | LangChain's `RecursiveCharacterTextSplitter` for Markdown, 1,500 characters with 200 overlap; code split along its classes and functions |
| Reranking | Optional: Claude Haiku 5.5 through the Anthropic SDK, about $0.001 and 1.1 seconds a search |
| Sign-in | [oidc-provider](https://github.com/panva/node-oidc-provider): the server is its own OAuth authorization server |
| Admin client ([client/](client)) | Angular 22, zoneless, with `oidc-client-ts` |
| Skill ([skills/ideablade-docs](skills/ideablade-docs/SKILL.md)) | Tells Claude when and how to use the tools; installed as a plugin from this repository |

Claude can't make the embeddings: Anthropic has [no embedding model](https://platform.claude.com/docs/en/build-with-claude/embeddings). Claude is the assistant that uses the search results, and optionally reranks them.

## Run the server

It runs on Windows, macOS and Linux. You need:

- **Docker:** [Docker Desktop](https://www.docker.com/products/docker-desktop/) on Windows and macOS. On Linux, [Docker Engine](https://docs.docker.com/engine/install/) with the Compose plugin is enough, or Docker Desktop.
- **[Ollama](https://ollama.com/download)**, which makes the embeddings on your machine.
- **[Node.js](https://nodejs.org/) 26.** With a version manager (nvm, nvs, fnm), switch to 26 first.

Start Docker and Ollama, then run these commands in the repository's root. They are the same in PowerShell, bash and zsh.

1. Get the embedding model:

   ```shell
   ollama pull qwen3-embedding:0.6b
   ```

2. Start the database:

   ```shell
   docker compose up -d --wait
   ```

3. Install and start the server:

   ```shell
   npm ci --prefix node
   npm start --prefix node
   ```

   It listens on http://localhost:5280 and updates the database schema when it starts. On the first start, with a new database, it adds the sources listed in [node/sources.json](node/sources.json) and creates an administrator, `admin@ideablade-docs.test` with the password `local-development-only`, for local development only.

4. In a second terminal, start the admin client:

   ```shell
   npm ci --prefix client
   npm start --prefix client
   ```

   Open http://localhost:4300 and sign in. The sources are there with their pages: the first start downloaded the [store snapshot](#store-snapshot) (48 MB) and loaded it, so they can be searched at once. Each source updates itself once a week, counted from when the snapshot was made: with a snapshot older than a week, the updates start right away (one at a time) and embed only what changed since. **Update** on a source's **Ingestion** tab runs one now. Without the snapshot (offline, or `STORE_SNAPSHOT_URL=none`), the sources have no pages until they are updated: the first update of Breeze 3 Client (docs) takes about 6 minutes, and the repositories with their code take longer.

   Instead of the dev server, you can build the client once with `npm run build --prefix client`; the server then serves it at http://localhost:5280.

**Reranking** makes searches better (see [Search quality](#search-quality)) and is off by default, because it needs an Anthropic API key. To use it, put the key in `node/.env`, which is gitignored, as a line `ANTHROPIC_API_KEY=...`. These ask for the key without showing it, and write the file (replacing it):

On macOS and Linux (bash, zsh):

```shell
printf 'Anthropic API key: ' && read -rs k && echo && printf 'ANTHROPIC_API_KEY=%s\n' "$k" > node/.env && unset k
```

On Windows (PowerShell):

```powershell
$k = Read-Host "Anthropic API key" -AsSecureString; "ANTHROPIC_API_KEY=$([Net.NetworkCredential]::new('', $k).Password)" | Set-Content -Encoding ascii node/.env
```

Then start the server with `npm run start:rerank --prefix node` instead of `npm start`.

The server prints a line for each tool call: the tool, the user, its arguments, the size of the answer and how long it took.

**Stopping:** Ctrl-C stops the server and the client. `docker compose stop` stops the database and keeps its data; `docker compose down -v` deletes the data.

### Run it in Docker

The whole application can also run in one container: the server with the admin client built in, PostgreSQL with pgvector, and Ollama with the embedding model. Only Docker is needed. The [Dockerfile](Dockerfile) builds it, [docker/entrypoint.sh](docker/entrypoint.sh) starts the three and stops them in order, and [compose.app.yaml](compose.app.yaml) runs it. It runs in production mode, so nothing has a default password.

1. Put the first administrator in `.env` in the repository's root (gitignored), for the first start:

   ```shell
   FIRST_ADMIN_EMAIL=you@example.com
   FIRST_ADMIN_PASSWORD=...
   ```

   The password needs at least 12 characters. A shorter one stops the server at startup with `UserError: Passwords must be at least 12 characters.`, and the container keeps restarting; fix `.env` and run the `up -d` command below again.

2. Build and start it:

   ```shell
   docker compose -f compose.app.yaml up -d --build
   ```

   With an NVIDIA GPU, add the GPU file (see below):

   ```shell
   docker compose -f compose.app.yaml -f compose.gpu.yaml up -d --build
   ```

   The first build takes a few minutes and downloads the embedding model into the image. Open http://localhost:5280, sign in, and update the sources as above; the container downloads the [store snapshot](#store-snapshot) on its first start too, so they have their pages already. Once the administrator exists, remove the two `FIRST_ADMIN_` lines.

**Reranking.** Add these to `.env`, then run the same `up -d` command again, which recreates the container with them:

```shell
ANTHROPIC_API_KEY=...
RERANK=claude-haiku
```

The server's first lines then say `Reranker: claude-haiku`. The container needs to reach `api.anthropic.com`. Without the key, searches work but aren't reranked.

**Embeddings: CPU or GPU.** Searches embed one short question and don't notice the difference; the first update of a source does. On the development laptop the container embedded about 25 passages a minute on the CPU and about 340 on the GPU (a GTX 1650), so IdeaBlade Validation with its code (914 passages) takes over half an hour on the CPU and a few minutes on the GPU.

- **An NVIDIA GPU in the container:** the image includes Ollama's CUDA 12 and 13 libraries (2.6 GB), and [compose.gpu.yaml](compose.gpu.yaml) gives the container the GPU. That needs Docker Desktop with WSL 2 on Windows, or the NVIDIA Container Toolkit on Linux, and an NVIDIA driver recent enough for Ollama's CUDA builds (CUDA 12.8 and 13.1): 570 or later. With an older driver Ollama finds no CUDA device and uses the CPU; the log's `inference compute` line says which (`library=CUDA` or `library=cpu`). On the development laptop's GTX 1650 it found none with driver 538.92 and used CUDA 13 with 621.47. After updating the driver on Windows, restart Docker Desktop's WSL VM (quit Docker Desktop, `wsl --shutdown`, start it again, or restart Windows): until then containers still see the old driver, and `nvidia-smi` in a container says `Failed to initialize NVML`.
- **The host's Ollama:** set `OLLAMA_URL=http://host.docker.internal:11434` in `.env`, and the container doesn't start its own. That uses whatever GPU the host's Ollama can use, Vulkan included, and suits Docker Desktop on macOS, which has no GPU for containers.
- **A smaller image without the CUDA libraries:** set `OLLAMA_LIBS=cpu` in `.env` before building.

**Other notes.**

- **A watchdog restarts a hung Ollama runner** (see [Ingestion](#ingestion)). Every 30 seconds [docker/ollama-watchdog.mjs](docker/ollama-watchdog.mjs) asks a loaded model for a one-word embedding. It ends the runner when two of these in a row get no answer within 90 seconds, or when the model has been unloading for over a minute, and logs a line starting `Ollama watchdog:`. It never loads a model or keeps one loaded. With `OLLAMA_URL` set, the container has no Ollama of its own and no watchdog.
- **Data** is in the volume `ideablade-docs-app_data`: the database, and a database password made on the first start. PostgreSQL and Ollama listen only inside the container; only port 5280 is published, on 127.0.0.1.
- **Another port:** set `APP_PORT=8080` and `PUBLIC_URL=http://localhost:8080` together. Tokens are tied to `PUBLIC_URL`, so it must be the address clients use. Behind a reverse proxy with HTTPS, set `PUBLIC_URL` to the public `https://` address and `TRUST_PROXY` (see [Settings](#settings)).
- **Logs and stopping:** `docker compose -f compose.app.yaml logs -f` shows the server's lines. `docker compose -f compose.app.yaml down` stops it and keeps the data; add `-v` to delete the data. The development database of `compose.yaml` is a separate project, so both can run at once.

## Connect Claude Code

Two parts: the MCP server gives Claude the tools, and the skill tells it to use them.

### Add the MCP server

With the server running:

```shell
claude mcp add --transport http --scope user ideablade-docs http://localhost:5280/mcp
```

Start a new session, run `/mcp`, choose `ideablade-docs` and sign in. Any user may connect, not only administrators. `--scope user` makes the server available in every project. Keep the name `ideablade-docs`: it is part of the tools' names, and the skill uses them.

Claude on the web and the custom connectors in Claude Desktop connect from Anthropic's cloud, so they can't reach `localhost`. They need the server on a host of your own that they can reach over HTTPS (see `PUBLIC_URL` and `TRUST_PROXY` in [Settings](#settings)).

### Install the skill

Without the skill, Claude has the tools but often answers from memory instead. The [ideablade-docs skill](skills/ideablade-docs/SKILL.md) tells it to look up anything about Breeze (the client and the .NET server), IdeaBlade Validation and its editor, and the TempHire sample apps first, how to search and read efficiently, and what to do when the server isn't running.

This repository is also a plugin marketplace with one plugin, `ideablade-docs`, that holds the skill.

**For yourself, in every project.** In Claude Code:

```
/plugin install ideablade-docs --marketplace Breeze/ideablade-docs
```

That adds the marketplace and installs the plugin in one step (Claude Code 2.1.275 or later). In two steps, or from a terminal:

```shell
claude plugin marketplace add Breeze/ideablade-docs
claude plugin install ideablade-docs@ideablade-docs
```

Then restart Claude Code, or run `/reload-plugins`. The skill loads as `ideablade-docs:ideablade-docs` and fires on its description, so prompts don't change. If you have a copy of it in `~/.claude/skills/ideablade-docs` or in a project's `.claude/skills/`, delete it, or it loads twice.

**For everyone working on a project.** From the project's root:

```shell
claude plugin marketplace add Breeze/ideablade-docs --scope project
claude plugin install ideablade-docs@ideablade-docs --scope project
```

That writes `extraKnownMarketplaces` and `enabledPlugins` to the project's `.claude/settings.json`. Commit it: everyone who opens the project and trusts the folder is offered the plugin. They still need the MCP server added as above.

**Updating.** The plugin follows this repository's `main`. `claude plugin marketplace update ideablade-docs` fetches the newest commit, and `claude plugin update ideablade-docs@ideablade-docs` moves the installed plugin to it; then start a new session.

**Changing the skill.** Edit [skills/ideablade-docs/SKILL.md](skills/ideablade-docs/SKILL.md), then run `claude plugin validate .` in the repository's root, which checks [.claude-plugin/marketplace.json](.claude-plugin/marketplace.json). Changes reach users once they're on `main` and users update. After adding a source for another library, add the library to the skill's description, so that Claude knows to look it up.

### The tools

| Tool | What it does |
|---|---|
| `search_docs` | Finds passages for a question or an API name, in every source or in one. Each passage says its source. Docs only, never code. |
| `search_code` | Finds passages of code, in the sources that include it, each with its file and lines (`client/src/main.ts#L10-L40`). |
| `read_page` | Returns a page as Markdown, or one section of it, in parts if it's long. A section is named by the anchor in a search result's URL (`api/classes/EntityManager#savechanges`) or by its heading (`saveChanges()`). For a code file: the whole file, or some lines (`L10-L40`). Needs the source when the path is in more than one, such as `home`. |
| `list_pages` | Lists the pages and their paths, by source; with `files`, the code files. |

When a client connects, the server's instructions list the sources, each with its description, and say which include their code. The docs come first: `search_code` is for what they don't answer, so a search for a feature finds the guide before the code.

## Manage the sources

### Sources

Each source has a name, the URL its crawl starts from, and optionally a description for assistants. The admin client lists them on the left; each has its own **Ingestion**, **Pages**, **Search** and **Settings**. **Search all sources** searches the way an assistant does when it names no source.

The URL decides how a source is read:

| URL | Read as |
|---|---|
| `https://github.com/owner/repo/blob/main/README.md` (any Markdown file), or `https://github.com/owner/repo` for the README of the default branch | **Markdown on GitHub.** The crawl follows links to other Markdown files in the same repository and branch, in the starting file's folder or below; a link to a folder reads its README.md. Files come from raw.githubusercontent.com, so the repository must be public. Pages link to the files on github.com, with GitHub's anchors. |
| Any other `https://` address | **A VitePress site**, starting from that page, with any API reference that DocFX built into it. The crawl follows links to pages in its folder or below. A site's API reference may be generated at build time and missing from its repository, so the published site is what's read. |

- **The name is what assistants pass** as `source`, so keep it short and recognizable (`Breeze 3 Client (docs)`). Names are unique, ignoring case.
- **The description is what assistants are told** about the source when they connect: what the library is, and what to keep in mind (Breeze 3's says that it differs from Breeze 2.x). Keep it short: Claude Code cuts off the server's instructions after about 4,000 characters, and they hold every description first, then how to use the tools.
- **A page that nothing links to isn't found.** Neither kind of source reads a sitemap or lists a repository for its docs.
- **A GitHub source can include its code** (**Include the code** in its settings). Each run then also downloads the repository's archive once and reads every code file in the starting file's folder or below: TypeScript, JavaScript, C#, project files, HTML, CSS, JSON, SQL and scripts. Generated and vendored files are left out (`node_modules`, `dist`, `bin`, `obj`, `Migrations`, `wwwroot`, lock files, `.d.ts`, `*.Designer.cs`, minified files), and so are files over 200 KB. Each passage of code links to its lines on GitHub. Submodules aren't in GitHub's archives, so a repository that includes another (the TempHire clients include the server) gets only its own code. temphire.server's 106 files made 634 passages, embedded in 3 minutes.
- **A branch with a slash in its name won't work** in a GitHub URL: the branch is one segment of the path.
- **A new database starts with the sources in [node/sources.json](node/sources.json),** with their pages from the [store snapshot](#store-snapshot), each updated once a week (the longest interval the admin client offers). After adding or changing sources, run `npm run export-sources` in `node/` to write them to that file, set `updateEveryHours` back to 168 for any source with another schedule in your store, commit it, and publish a new snapshot: a source that isn't in it starts without pages. A database that already exists is never changed by it, even when it has no sources.
- **Deleting a source** removes its pages and run history. A source with a queued or running run can't be deleted.
- **Changing the URL** takes effect at the next run. If most pages then look gone, the removal guard below asks for approval.

### Ingestion

| Run | What it does |
|---|---|
| Check for changes | Compares the source with the store and changes nothing. |
| Update | Stores what's new or changed, and removes what's gone. |
| Rebuild | Splits and embeds every page again. |

Each source's **Ingestion** tab starts and cancels its runs, shows their progress and what changed, and schedules its updates. The schedule only works while the server is running, and counts from the source's last update or rebuild, even a failed one. Runs happen one at a time across all sources, in the order they were queued; a source has at most one queued or running run.

- **Only real changes count.** "Defined in" links on the Breeze site contain the commit it was built from, so every publish would change every API page; the extractor leaves them out. When a page does change, its unchanged passages keep their vectors, and so does text that appears in another source. An update without changes took 7 seconds for Breeze 3's 188 pages, and under a second for IdeaBlade Validation's 11 files.
- **A run changes everything or nothing.** Pages are read and embedded first, then stored in one transaction. If a page can't be read (other than a 404), or embedding fails, the store stays as it was.
- **Many missing pages need approval.** An update or rebuild that would remove more than 20% of a source's pages stops, because a half-published site looks the same as one with deleted pages. If they really are gone, click **Remove the pages** on the failed run.
- **Embedding takes time:** the first update took about 6 minutes for Breeze 3 (1,347 passages) and a minute for IdeaBlade Validation (198), on a laptop with a GTX 1650.
- **Ollama can hang.** Its model runner sometimes stops answering, with a CPU core busy and the GPU idle, and `ollama ps` shows the model as `Stopping...` for good ([ollama/ollama#17428](https://github.com/ollama/ollama/issues/17428), open in Ollama 0.40.22). A batch of passages that gets no answer within 5 minutes is retried, up to 4 times, and then the run fails. Ending the runner fixes it: Ollama starts a new one, and the retry goes through. On Windows, end `llama-server.exe` in Task Manager, or restart Ollama; the [Docker image](#run-it-in-docker) does it by itself.

### Store snapshot

Embedding every source takes hours on a CPU (10,622 passages at about 25 a minute). A **store snapshot** skips that: a new database starts with the pages, passages and embeddings of the sources in [node/sources.json](node/sources.json), and can be searched at once. It is published as the asset of this repository's [store-snapshot release](https://github.com/Breeze/ideablade-docs/releases/tag/store-snapshot), and a new installation downloads it by itself.

- **What it holds:** each source's pages and passages with their vectors, and nothing else: no users, password hashes, signing keys, OAuth data or ingestion history. It is `store.jsonl.gz`, gzipped JSON lines, with the vectors as their exact float32 values. All 10 sources make 48 MB (the vectors hardly compress); the database they make is about 114 MB.
- **Loading it:** on the first start with a new database, after adding the sources of `sources.json`, the server loads `node/snapshot/store.jsonl.gz` if it's there, and otherwise downloads the release's (`STORE_SNAPSHOT_URL`, see [Settings](#settings)) to a temporary file it deletes afterwards. It loads each source with the same name and URL, and its log says what it loaded and what it left out, and why. If the download fails (offline, a firewall), the server starts without it, and the sources are ingested as before. For a database that already exists, `npm run load-snapshot` in `node/` (with the server stopped) loads it into the sources that have no pages yet, from the same places.
- **What the admin client shows:** one run for each source, with **snapshot** in the By column, started when the snapshot was made, with every page new and every passage reused. Schedules count from it, so a source on the weekly schedule is updated at the first start if the snapshot is over a week old. Without the snapshot, a source with a schedule has no run yet, so its first update starts right away.
- **An old snapshot is still useful.** The next update of a source treats the loaded pages as its own: it embeds only what changed since the snapshot, and re-splits pages if the chunker or `pipelineVersion` changed since. Loaded into an unchanged source, an update of IdeaBlade Validation found nothing to do. Vectors of another embedding model are never loaded.
- **It isn't in the repository:** at 48 MB, every new snapshot would stay in its history for good, so `node/snapshot/*.gz` is gitignored.

**Publishing a new snapshot,** after adding sources, changing the embedding model, or when the docs have changed a lot:

1. Update every source in the development database ([compose.yaml](compose.yaml)), or another store in `DATABASE_URL` whose sources match `sources.json`.
2. In `node/`, write the snapshot from it:

   ```shell
   npm run export-snapshot
   ```

3. Replace the release's asset, keeping its URL, and update the date and counts in its notes:

   ```shell
   gh release upload store-snapshot node/snapshot/store.jsonl.gz --clobber -R Breeze/ideablade-docs
   gh release edit store-snapshot -R Breeze/ideablade-docs --notes-file <notes>
   ```

   The release is never marked as the latest: it isn't a version of the server, and the tag stays where it is.

## Search

A search runs two searches and combines them: vectors for meaning, and PostgreSQL full-text search for exact API names, fused by reciprocal rank. With reranking on, Claude Haiku then reads the question with the best 20 candidates and puts them in order. If Ollama isn't running, search uses keywords only; if Claude can't be reached, the results stay in search order. Either way, the result says so.

Each passage's URL ends in the anchor of the section it starts in (in the Breeze API reference, the member, such as `#savechanges`), so `read_page` can return that section alone.

### Search quality

`npm run eval` (in `node/`) measures retrieval on 68 questions about Breeze 3, each with the pages that answer it ([node/evals/questions.json](node/evals/questions.json)). A result counts when it's from a page that answers the question. With the default chunker and the current query instruction (December 2026):

| | First | Top 5 | Top 6 | Top 10 | MRR | Time per search |
|---|---|---|---|---|---|---|
| Hybrid search | 43 | 57 | 57 | 59 | 0.722 | 164 ms |
| With Claude Haiku reranking | 56 | 64 | 66 | 66 | 0.876 | 1158 ms |

`search_docs` returns 6 passages by default. Without reranking, 11 of the 68 questions get no passage from a right page among them, and returning 10 only finds 2 of those: the others are further down. Haiku, reading 20 candidates, moves most of them to first or second. So reranking is worth its second wherever there's an API key.

The chunkers compared earlier, with a query instruction that named Breeze (first / top 5 / MRR):

| Chunker | Hybrid | With Haiku |
|---|---|---|
| A heading chunker (the retired .NET server's) | 44 / 59 / 0.733 | 50 / 64 / 0.827 |
| heading, at most 1500 characters | 41 / 57 / 0.690 | 49 / 64 / 0.822 |
| **recursive-1500** (the default) | 44 / 57 / 0.729 | **55 / 64 / 0.871** |
| each heading section, 1000 characters | 35 / 53 / 0.601 | 51 / 62 / 0.826 |

Local cross-encoders (MiniLM, gte-modernbert, mxbai-base, bge-m3 through Transformers.js) were tried as rerankers too. On the first 24 questions mxbai-base came close to Haiku (MRR 0.816 against 0.833), but took 20 seconds a search on a laptop CPU, against Haiku's 1.1 seconds. On the laptop's GPU through DirectML, they crashed Windows (see [node/src/config.ts](node/src/config.ts)).

The questions were written by someone who knew the docs, so they likely share its wording more than real questions would. There are no questions about IdeaBlade Validation yet.

## Settings

Environment variables, or `node/.env` (gitignored). In development everything has a default. With `NODE_ENV=production` there are no defaults: the server won't start without `PUBLIC_URL`, `DATABASE_URL` and, when there are no users yet, the first administrator.

| Setting | Value |
|---|---|
| `PUBLIC_URL` | The public origin, such as `https://docs.example.com`. It's the OAuth issuer, and tokens are tied to it. Default `http://localhost:5280`. |
| `PORT` | Where to listen, if not the port in `PUBLIC_URL`. |
| `DATABASE_URL` | PostgreSQL with pgvector. Default: the database in [compose.yaml](compose.yaml). The first migration creates the extension, which can need extra rights. |
| `ADMIN_ORIGINS` | Where the admin client runs besides `PUBLIC_URL`, comma separated. Default `http://localhost:4300`, its dev server. |
| `FIRST_ADMIN_EMAIL`, `FIRST_ADMIN_PASSWORD` | Only for the first start, when there are no users. The password needs at least 12 characters, like every password here; otherwise the server stops at startup. Remove them afterwards. |
| `ANTHROPIC_API_KEY` | For reranking with Claude. |
| `RERANK` | `none` (default), `claude-haiku`, or a local reranker such as `mxbai-base`. `npm run start:rerank` starts the server with `claude-haiku`, unless `RERANK` names another. |
| `CHUNKER` | `recursive-1500` (default), `heading`, `heading-1500` or `section-1000`. A change re-splits every page at the next update. |
| `OLLAMA_URL` | Default `http://127.0.0.1:11434`. Keep Ollama on a private network: it has no sign-in. |
| `STORE_SNAPSHOT_URL` | Where a new database downloads the [store snapshot](#store-snapshot) from, when `node/snapshot` has none. Default: the asset of this repository's `store-snapshot` release, in production too. `none` turns the download off. |
| `TRUST_PROXY` | The addresses of your reverse proxies. Without them, the server doesn't believe their HTTPS and client address headers. |
| `WWWROOT` | The built admin client, served at `PUBLIC_URL`, relative to `node/`. Default `wwwroot` (so `node/wwwroot/`), where `npm run build --prefix client` puts it. |

The OAuth server's keys are made at the first start and kept in the database (`server_keys`), so they survive deployments.

Refresh tokens are issued to every client, whether or not it asks for `offline_access`: oidc-provider drops that scope from requests without `prompt=consent` (an OpenID Connect rule), and the admin client doesn't send that prompt. Claude Code does, and its consent grants `offline_access` too.

Two things keep Claude Code signed in when something goes wrong during a refresh:

- **A used refresh token works for another 60 seconds** (`refreshTokenGraceSeconds` in [adapter.ts](node/src/server/auth/adapter.ts)), counted from its first use. Claude Code can end before it stores the new token, or two sessions can send the same one. After that, using it again revokes every token of that sign-in, because it may have been stolen. The price: someone who steals a refresh token and uses it within a minute of its first use isn't noticed by that check.
- **The last good client metadata document is used for up to 7 days** when the client's site can't be reached or answers with a 5xx error ([provider.ts](node/src/server/auth/provider.ts)). Claude Code's client id is the address of such a document, and without it the server would answer `invalid_client`, which makes Claude Code drop its sign-in. Any other answer still refuses the client, and a 404 or 410 also drops the kept document. Every failed fetch is logged, in a line starting `Client metadata document`. The documents are kept in memory, so after a restart the first fetch has to succeed.

## Security

The server follows the authorization part of the [MCP specification of 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization):

- **Flow:** authorization code with PKCE, S256 only. Access tokens are opaque and stored, so revoking one, changing a password or deleting a user ends them at once. Refresh tokens are replaced at each use, and reusing an old one revokes the sign-in, after a [grace period](#settings) of 60 seconds.
- **Discovery:** Protected Resource Metadata, authorization server metadata, and the `iss` parameter in responses.
- **One resource per token:** a token for `/mcp` is refused at `/api`, and the other way round. MCP clients can't get a token for the API. The API also needs an administrator, and neither accepts the sign-in cookie.
- **Client registration:** Client ID Metadata Documents (oidc-provider's experimental support; a document whose redirect URIs are all on loopback counts as a native app, so any port works), and Dynamic Client Registration for older clients, which MCP has deprecated.
- **Consent is asked for every time.** Any program on a computer can use the id of a client that redirects to `localhost`, so a remembered consent could give it a token unnoticed. The page shows where the client redirects to, and warns when that's this computer.
- **Accounts:** only administrators create them. Five wrong passwords lock an account for five minutes. Passwords are hashed with scrypt. Sign-in, authorization and registration are rate limited by IP address.
- **Crawling** follows only `https://` addresses an administrator entered, and links within them.

## Development

### Where things are

| Folder | What's in it |
|---|---|
| [node/src/server](node/src/server) | The HTTP server: [app.ts](node/src/server/app.ts) (routes), [api.ts](node/src/server/api.ts) (admin API), [mcp.ts](node/src/server/mcp.ts) (tools), [sources.ts](node/src/server/sources.ts), [ingestion.ts](node/src/server/ingestion.ts), [search.ts](node/src/server/search.ts), [schema.ts](node/src/server/schema.ts) (migrations), [auth/](node/src/server/auth) |
| [node/src/site](node/src/site) | Reading sources: [kinds.ts](node/src/site/kinds.ts) tells them apart by URL, [crawl.ts](node/src/site/crawl.ts) and [extract.ts](node/src/site/extract.ts) read VitePress sites and DocFX API references, [github.ts](node/src/site/github.ts) reads Markdown on GitHub, [sections.ts](node/src/site/sections.ts) rebuilds each kind's anchors |
| [node/src/chunkers](node/src/chunkers) | The chunkers the experiments compare; the server uses one of them |
| [node/src/cli](node/src/cli), [node/evals](node/evals) | The retrieval experiments, and the commands that export sources and snapshots |
| [node/snapshot](node/snapshot) | Where a local [store snapshot](#store-snapshot) goes; [snapshot.ts](node/src/server/snapshot.ts) writes, downloads and loads it |
| [node/scripts](node/scripts) | End-to-end checks against a running server |
| [client](client) | The admin client |
| [Dockerfile](Dockerfile), [docker](docker), [compose.app.yaml](compose.app.yaml), [compose.gpu.yaml](compose.gpu.yaml) | The all-in-one container |
| [skills](skills), [.claude-plugin](.claude-plugin) | The skill, and the marketplace that offers it as a plugin |

### Changing the pipeline

- **After changing the HTML conversion, an extractor, the GitHub reader or a chunker,** increase `pipelineVersion` in [ingestion.ts](node/src/server/ingestion.ts). The next update of each source then processes every page again, but only embeds passages whose text is different.
- **Another kind of source** needs a crawler that returns pages divided into sections, a branch in [kinds.ts](node/src/site/kinds.ts) (and in its `CHECK` constraint, through a migration), and its way of making anchors in [sections.ts](node/src/site/sections.ts). The VitePress anchors were checked against all 5,853 on the Breeze 3 site, the GitHub ones against all 116 that GitHub renders for IdeaBlade Validation.
- **After changing the embedding model** (`embeddingModel` in [config.ts](node/src/config.ts)), run an update of every source, which embeds everything again. Until then, old passages are only found by keyword. The model must return 1024 dimensions; another size needs a migration. Set `queryPrefix` to what the new model expects. A [store snapshot](#store-snapshot) from the old model is then left out, so publish a new one.

### Retrieval experiments

In `node/`. The experiments use their own tables (`pages`, `chunks`, `embeddings`), separate from the server's.

| Command | What it does |
|---|---|
| `npm run crawl [-- --url <url>]` | Reads a source (by default the Breeze 3 site) into the experiment tables |
| `npm run index [chunker ...]` | Splits and embeds the pages with each chunker |
| `npm run search -- "question" [--chunker c] [--method m] [--reranker r]` | One search |
| `npm run eval -- [--chunkers a,b] [--methods m,n] [--rerankers r,s] [--questions 1-24]` | The comparison in [Search quality](#search-quality); the results go to `node/evals/results/` (gitignored) |

### Checks

In `node/`, with the server running in development and the store filled. Wait a minute between runs, or the rate limits make checks fail. Each run leaves a registered client in the database.

| Command | What it checks |
|---|---|
| `node --env-file-if-exists=.env scripts/oauth-check.mjs` | Sign-in from discovery to tool calls, reused refresh tokens, a client's site that can't be reached, and above all what must be refused. It needs the server's database settings (and `PUBLIC_URL`, if set), internet access (it signs in with Claude Code's own published metadata document), and the Breeze 3 site as a source with pages, under any name. |
| `node scripts/sources-check.mjs` | The sources: what the admin API refuses, runs per source, the queue across sources, the schedule, and the MCP tools across sources. It adds and ingests the IdeaBlade Validation source if there isn't one. |
| `npm run typecheck` | The server's types. There are no unit tests for the server; the admin client's are `npm test --prefix client` (from the root). |
| `claude plugin validate .` (from the root) | The plugin marketplace. |

## Known gaps

- **One instance only.** The running ingestion's cancellation, rate limits and the metadata document cache are in memory.
- **Registered clients are never cleaned up.**
- **No self-service:** no sign-up, password reset by email, or multi-factor authentication.
- **No rate limit or budget on MCP searches.** Every search uses Ollama and, with reranking, Claude.
- **Private GitHub repositories** can't be read as sources: there is no token setting.
- **Nothing is deployed,** and a hosted setup hasn't been tested. [Settings](#settings) lists what it needs. The [Docker image](#run-it-in-docker) was tested on one machine, on localhost.

## History

This repository started as two: an ASP.NET Core server with this admin client, and a Node port of that server with better search. They were combined in December 2026, and the .NET server was retired. Its code is in the history, up to the commit "Retire the .NET server".

## License

[MIT](LICENSE), copyright IdeaBlade.
