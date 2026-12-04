---
name: breeze-docs
description: Breeze (BreezeJS, the breeze-client npm package) - look it up with the breeze-docs MCP tools first. Use before answering any question about Breeze, and before planning, writing, changing, reviewing or debugging code that uses it, including upgrades from Breeze 2.x or 1.x, Breeze metadata, and servers that Breeze clients call.
---

# Breeze docs

The `breeze-docs` MCP server has the Breeze 3 guides and the complete API reference. They are the
**source of truth** for Breeze 3. Most of what you remember describes Breeze 1.x and 2.x, whose
API differs, so base every Breeze API, option and pattern you use on what the docs say.

## Look it up

1. **Check the version** of `breeze-client` in the project's `package.json`, if there is one.
   These docs cover version 3. For an older version, say so, and use them only for upgrading,
   starting with `guide/migrating-from-2x`.
2. **Search** with `mcp__breeze-docs__search_docs`: once for the task, as a question, and once for
   each API you are going to use, by its exact name (`EntityManager.saveChanges`). Add `section`
   (`guide`, `query`, `metadata`, `server` or `api`) to narrow a search that finds too much. If a
   search doesn't find the answer, try other words, then look for a likely page with
   `mcp__breeze-docs__list_pages`.
3. **Read around a passage** with `mcp__breeze-docs__read_page` before writing code from it. A
   passage can leave out what is around it, such as setup, imports, limits, or that a type is
   deprecated.
   - **API reference** (`api/...`): read the member's section, not the page. Pass the anchor after
     `#` in the passage's URL as `section` (`savechanges`), or the member's heading
     (`saveChanges()`). A section has the member's signatures, parameters, returns and notes; API
     pages run to 60,000 characters and more.
   - **Guides** (everything else): read the whole page when you write code from it, since setup and
     imports are often elsewhere on the page. For a question about one topic, its section is enough.
   - If a page or section says there are more parts, read those that cover what you are using.

You are done when a passage or page you have read supports every Breeze API, option and pattern
in your answer or code. Then give the URLs of the pages you relied on.

If the docs don't answer something, say so. Then look in the installed package's types
(`node_modules/breeze-client`), and say which parts come from there.

## The server side

These docs cover what a Breeze client expects from its server, and have an overview of the .NET
server (`server/dotnet`). For server code, such as controllers, `PersistenceManager` and save
interceptors, also use the .NET server's own docs, which the tools don't search:
https://breeze.github.io/breeze-server-v3/

## If the tools are missing or fail

A tool may only need loading: if it is listed as deferred, load it first.

If a search says that semantic search is unavailable, it matched keywords only. Keep going, search
for exact API names and terms from the docs, and tell the user that Ollama may not be running.

If the tools are still missing or fail, tell the user, with what fits:

- **Not set up:** `claude mcp add --transport http --scope user breeze-docs http://localhost:5280/mcp`,
  then start a new session.
- **Not signed in:** run `/mcp`, choose `breeze-docs` and authenticate.
- **Not running:** start the server as its README says. It needs its database, in Docker.

Until they work, use the published docs at https://breeze.github.io/breeze-client-v3/ in the same
way, and say that you did. If you can't reach those either, say that what you write about Breeze
is unverified.
