// The MCP endpoint: three read-only tools over the store, across all its sources. Stateless: each
// request gets its own server and transport, so any instance can answer any request.
//
// The tools return Markdown, not JSON: it's what a model reads best, and JSON would escape every
// quote in the code samples.

import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { pool } from '../db.ts';
import type { SourceKind } from '../site/kinds.ts';
import { findSection, headings } from '../site/sections.ts';
import { maxLimit, searchDocs } from './search.ts';
import { listSources, type Source } from './sources.ts';

const homePath = 'home';
const partLength = 40_000;

const displayPath = (path: string) => (path === '' ? homePath : path);
const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
/** A result the model reads as a failed call, with a reason it can act on. */
const failure = (value: string) => ({ ...text(value), isError: true });

/** What the assistant is told at the start: the sources, and how to use the tools. */
function instructions(sources: Source[]): string {
  const list = sources.map((s) => `- ${s.name}${s.description ? `: ${s.description}` : ''}`).join('\n');
  return `Documentation of IdeaBlade's libraries, from these sources:
${list || '- (none yet)'}

Check these docs first: before relying on what you remember, and before reading these projects'
code, local or on GitHub. That includes questions about how a library is used in an application:
the docs have examples, and link the files of the sample apps that do each thing. Start with
search_docs, which searches every source unless you name one, then call read_page for the full
text of a page, or of just the section a passage came from.`;
}

async function createServer(): Promise<McpServer> {
  const sources = await listSources();
  const names = sources.map((s) => s.name);
  const sourceNames = names.length ? names.map((n) => `"${n}"`).join(', ') : 'none yet';
  const server = new McpServer(
    { name: 'ideablade-docs', title: 'IdeaBlade documentation', version: '1.0.0' },
    { instructions: instructions(sources) },
  );
  const annotations = { readOnlyHint: true, openWorldHint: false };
  const sourceParameter = z.string().optional().describe(`Optional. Only this source: ${sourceNames}.`);
  const sectionParameter = (what: string) =>
    z
      .string()
      .optional()
      .describe(`Optional. ${what} only this section of a source: the first part of a path, as list_pages shows it.`);

  /** The source a name stands for, a failure that lists them all, or undefined for no name. */
  const resolve = (name: string | undefined) => {
    if (!name?.trim()) return { source: undefined };
    const source = sources.find((s) => s.name.toLowerCase() === name.trim().toLowerCase());
    return source ? { source } : { error: failure(`There is no source '${name}'. The sources: ${sourceNames}.`) };
  };

  server.registerTool(
    'search_docs',
    {
      title: 'Search the IdeaBlade docs',
      description:
        'Searches the documentation: guides and API references. Returns the best matching passages, ' +
        'each with its source and the path to pass to read_page. Works for questions and for exact API names.',
      inputSchema: {
        query: z.string().describe('A question, or an API name such as EntityManager.saveChanges.'),
        source: sourceParameter,
        section: sectionParameter('Search'),
        limit: z.number().int().optional().describe(`How many passages to return, 1 to ${maxLimit}.`),
      },
      annotations,
    },
    async ({ query, source: sourceName, section, limit }) => {
      if (!query.trim()) return failure('query is empty.');
      const { source, error } = resolve(sourceName);
      if (error) return error;
      const result = await searchDocs(query, { sourceId: source?.id ?? null, section: section ?? null }, limit ?? 6);
      let output = result.warning ? `Note: ${result.warning}\n\n` : '';
      if (result.hits.length === 0) output += 'Nothing found. Try other words, or leave out the source or section.';
      for (const hit of result.hits)
        output +=
          `## ${hit.headingPath}\nSource: ${hit.source}\nPath: ${displayPath(hit.path)}\nURL: ${hit.url}\n\n` +
          `${hit.content}\n\n---\n\n`;
      return text(output);
    },
  );

  server.registerTool(
    'read_page',
    {
      title: 'Read an IdeaBlade docs page',
      description:
        'Returns a page of the documentation as Markdown, or one section of it. Long pages come in parts. ' +
        'For one method or topic, ask for its section: API pages are long, and a section is much shorter.',
      inputSchema: {
        path: z.string().describe('The path from search_docs or list_pages, e.g. guide/querying.'),
        source: z
          .string()
          .optional()
          .describe(`The page's source, as search_docs and list_pages show it: ${sourceNames}. Needed when the path is in more than one.`),
        section: z
          .string()
          .optional()
          .describe(
            'Optional. Only this section: the anchor after # in a search_docs URL (e.g. savechanges), ' +
              'or a heading (e.g. saveChanges()). Without it, the whole page.',
          ),
        part: z.number().int().optional().describe('Which part of a long page or section to return, starting at 1.'),
      },
      annotations,
    },
    async ({ path, source: sourceName, section, part = 1 }) => {
      const { source, error } = resolve(sourceName);
      if (error) return error;
      // A path straight from a URL, such as api/classes/EntityManager#savechanges, names a section too.
      const [pagePath = '', anchor] = path.split('#', 2);
      let wanted = pagePath.trim().replace(/^\/+|\/+$/g, '');
      if (wanted === homePath) wanted = '';
      const { rows } = await pool.query(
        `SELECT p.url, p.markdown, s.name AS source, s.kind FROM doc_pages p JOIN sources s ON s.id = p.source_id
         WHERE (p.path = $1 OR p.path = $2) AND ($3::int IS NULL OR p.source_id = $3)
         ORDER BY lower(s.name), p.path`,
        [wanted, `${wanted}/`, source?.id ?? null],
      );
      type Found = { url: string; markdown: string; source: string; kind: SourceKind };
      const pages = rows as Found[];
      const page = pages[0];
      if (!page)
        return failure(`There is no page '${path}'${source ? ` in ${source.name}` : ''}. Use a path from search_docs or list_pages.`);
      const sourcesWithIt = [...new Set(pages.map((p) => p.source))];
      if (sourcesWithIt.length > 1)
        return failure(
          `'${displayPath(wanted)}' is in more than one source: ${sourcesWithIt.map((n) => `"${n}"`).join(', ')}. ` +
            'Call read_page again with source.',
        );

      let url = page.url;
      let markdown = page.markdown;
      const sectionName = section?.trim() || anchor?.trim();
      if (sectionName) {
        const found = findSection(page.markdown, sectionName, page.kind);
        if (!found) {
          const contents = headings(page.markdown, page.kind)
            .filter((h) => h.level === 2 || h.level === 3)
            .map((h) => `${'  '.repeat(h.level - 2)}- ${h.text} (${h.anchor})`);
          return failure(
            `'${displayPath(wanted)}' has no section '${sectionName}'. Its sections:\n${contents.join('\n')}`,
          );
        }
        url = `${page.url}#${found.heading.anchor}`;
        markdown = found.text;
      }

      const parts = Math.max(1, Math.ceil(markdown.length / partLength));
      if (part < 1 || part > parts) return failure(`'${path}' has ${parts} part(s).`);
      const body = markdown.slice((part - 1) * partLength, part * partLength);
      const more = part < parts ? `\n\n(Part ${part} of ${parts}. Call read_page with part ${part + 1} for more.)` : '';
      return text(`Source: ${page.source}\nURL: ${url}\n\n${body}${more}`);
    },
  );

  server.registerTool(
    'list_pages',
    {
      title: 'List the IdeaBlade docs pages',
      description: 'Lists the pages of each source with their paths. To find something, use search_docs.',
      inputSchema: {
        source: sourceParameter,
        section: sectionParameter('List'),
      },
      annotations,
    },
    async ({ source: sourceName, section }) => {
      const { source, error } = resolve(sourceName);
      if (error) return error;
      const { rows } = await pool.query(
        `SELECT s.name AS source, p.path, p.title FROM doc_pages p JOIN sources s ON s.id = p.source_id
         WHERE (coalesce($1, '') = '' OR p.section = $1) AND ($2::int IS NULL OR p.source_id = $2)
         ORDER BY lower(s.name), p.path`,
        [section ?? null, source?.id ?? null],
      );
      if (rows.length === 0) return text('No pages found.');
      let output = '';
      let current: string | undefined;
      for (const page of rows as { source: string; path: string; title: string }[]) {
        if (page.source !== current) output += `${current === undefined ? '' : '\n'}## ${(current = page.source)}\n\n`;
        output += `- ${displayPath(page.path)}: ${page.title}\n`;
      }
      return text(output.trimEnd());
    },
  );

  return server;
}

/** Answers one MCP request. Authentication has already happened. */
export async function handleMcp(request: Request, response: Response): Promise<void> {
  const server = await createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  response.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, request.body);
}
