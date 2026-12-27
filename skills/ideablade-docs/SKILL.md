---
name: ideablade-docs
description: IdeaBlade's libraries and sample apps - Breeze (BreezeJS, the breeze-client npm package, and the Breeze .NET server: Breeze.AspNetCore.NetCore, Breeze.Persistence.EFCore on NuGet), IdeaBlade Validation (ideablade-validation on npm, IdeaBlade.Validation on NuGet) and its desktop editor, the IdeaBlade Validation Editor, the TempHire sample apps, and any other source the ideablade-docs MCP server lists - look them up with its tools first, before their code. Use before answering any question about them, before showing how they are used in an app, and before planning, writing, changing, reviewing or debugging code that uses them, including upgrades from Breeze 2.x or 1.x (or the .NET server from 7.x), Breeze metadata, validation metadata, and servers that their clients call.
---

# IdeaBlade docs

The `ideablade-docs` MCP server has the documentation of IdeaBlade's libraries, one **source**
each: the guides and complete API references of the Breeze 3 client, the Breeze .NET server and
IdeaBlade Validation, the docs of the validation editor, the TempHire sample apps, and whatever else its
admins have added, several with their code. The server's instructions list the sources it has now.
The docs are the **source of truth**. Most of what you remember about Breeze describes 1.x and 2.x, whose API
differs, and IdeaBlade Validation is newer than what you remember, so base every API, option and
pattern you use on what the docs say.

## Look it up

1. **Check the version** in the project's `package.json` or `.csproj`, if there is one. The Breeze
   docs cover breeze-client 3 and the .NET server 8. For an older version, say so, and use them
   only for upgrading: for the client, start with `guide/migrating-from-2x` in
   Breeze 3 Client (docs), then `UPGRADE` in breeze-client-v3; for the server, `UPGRADE` in
   breeze-server-v3. Which client works with which server is in `guide/versions` in Breeze 3
   Server (docs).
2. **Search** with `mcp__ideablade-docs__search_docs`: once for the task, as a question, and once
   for each API you are going to use, by its exact name (`EntityManager.saveChanges`,
   `createValidationService`). Pass `source` (its name, as the server's instructions list it) when
   you know which library the question is about: Breeze and IdeaBlade Validation share words such as
   validation, metadata and entity. Add `section` (the first part of a path, such as `api` or
   `docs`) to narrow a search that finds too much. If a search doesn't find the answer, try other
   words, then look for a likely page with `mcp__ideablade-docs__list_pages`.
3. **Read around a passage** with `mcp__ideablade-docs__read_page` before writing code from it,
   passing the passage's `source` and path. A passage can leave out what is around it, such as
   setup, imports, limits, or that a type is deprecated.
   - **API reference** (`api/...` in the sources named "(docs)"): read the member's section, not the page. Pass the
     anchor after `#` in the passage's URL as `section` (`savechanges`), or the member's heading
     (`saveChanges()`). A section has the member's signatures, parameters, returns and notes; API
     pages run to 60,000 characters and more.
   - **Guides** (everything else): read the whole page when you write code from it, since setup and
     imports are often elsewhere on the page. For a question about one topic, its section is enough.
   - If a page or section says there are more parts, read those that cover what you are using.

You are done when a passage or page you have read supports every API, option and pattern in your
answer or code. Then give the URLs of the pages you relied on.

Look up every new question this way, follow-ups in the same conversation included.

## Examples and sample apps

For how a library is used in an application, the docs come first too: search for the feature
without a `source`. The guides have examples; the sample apps' sources (TempHire) describe the
apps; the libraries' docs have "In TempHire" notes that link the files doing each thing.

Then the code. The server's instructions mark the sources that include their code ("with its
code"): search it with `mcp__ideablade-docs__search_code`, and read a file the docs or a search
point at with `read_page` (the path from the result, with its lines, such as
`client/src/main.ts#L10-L40`). For a source without its code, read the linked files in a local
clone if there is one, otherwise at the linked URL. Read further into the code only for what the
docs don't cover, and say which parts come from the code.

The libraries' own repositories are sources with their code too (breeze-client-v3,
breeze-server-v3). Search them with a `source` when the docs leave a question open: what a method
really does, a default or an edge case, an error message. Their tests show each API in use.

If the docs don't answer something, say so. Then search the library's code as above, or
look in the installed package's types (`node_modules/breeze-client`,
`node_modules/ideablade-validation`), and say which parts come from there.

## The server side

For server code, such as controllers, `[BreezeQueryFilter]`, `EFPersistenceManager` and save
interception (`BeforeSaveEntities`), search Breeze 3 Server (docs): the .NET server's guide, and its API
reference under `api/...`. For what a member really does, search breeze-server-v3 with
`search_code`. That source also has the Markdown the guide is made from (`docs/guide/...`), whose
code samples are only references to other files, so read the guide's pages in Breeze 3 Server
(docs) instead. Breeze 3 Client (docs) covers what a Breeze client expects from its server. For how
a whole server is put together, with validation on save, search TempHire (Server).

## IdeaBlade Validation

Search IdeaBlade Validation (docs) first: it has the guides, and the API references of the npm
package (`api/js/...`) and the NuGet package (`api/dotnet/...`). The IdeaBlade Validation source is
its repository: search its code for what a validator really does, defaults and error messages. It
has the same guides in Markdown (`docs/...`), so don't read a page in both.

## The validation editor

For installing or using the IdeaBlade Validation Editor, its `.ivproj` project files, or its own
code, search IdeaBlade Validation Editor. For the rules themselves, validators and the metadata
format, search IdeaBlade Validation (docs), also when the metadata is edited with the editor.

## If the tools are missing or fail

A tool may only need loading: if it is listed as deferred, load it first.

If a search says that semantic search is unavailable, it matched keywords only. Keep going, search
for exact API names and terms from the docs, and tell the user that Ollama may not be running.

If the tools are still missing or fail, tell the user, with what fits:

- **Not set up:** `claude mcp add --transport http --scope user ideablade-docs http://localhost:5280/mcp`,
  then start a new session.
- **Not signed in:** run `/mcp`, choose `ideablade-docs` and authenticate.
- **Not running:** start the server as its README says. It needs its database, in Docker.

Until they work, use the published docs in the same way, and say that you did:
https://breeze.github.io/breeze-client-v3/ for Breeze,
https://breeze.github.io/breeze-server-v3/ for the Breeze .NET server,
https://breeze.github.io/ideablade-validation/ for IdeaBlade Validation,
https://github.com/Breeze/ideablade-validation-editor for its editor. If you can't reach those
either, say that what you write about these libraries is unverified.
