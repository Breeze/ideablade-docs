// The MCP endpoint: three read-only tools over the store. Stateless: each request gets its own
// server and transport, so any instance can answer any request.
//
// The tools return Markdown, not JSON: it's what a model reads best, and JSON would escape every
// quote in the code samples.

import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { pool } from '../db.ts';
import { maxLimit, searchDocs } from './search.ts';
import { findSection, headings } from './sections.ts';

const instructions = `Documentation of Breeze 3 (the npm package breeze-client, version 3), a data management
library for JavaScript and TypeScript clients: the guides and the complete API reference.
Breeze 3 differs from Breeze 2.x and 1.x, so check these docs rather than relying on what
you remember. Start with search_docs, then call read_page for the full text of a page, or of
just the section a passage came from.`;

const homePath = 'home';
const partLength = 40_000;
const sections = 'guide, query, metadata, server or api';

const displayPath = (path: string) => (path === '' ? homePath : path);
const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
/** A result the model reads as a failed call, with a reason it can act on. */
const failure = (value: string) => ({ ...text(value), isError: true });

function createServer(): McpServer {
  const server = new McpServer(
    { name: 'ideablade-docs', title: 'IdeaBlade documentation', version: '1.0.0' },
    { instructions },
  );
  const annotations = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(
    'search_docs',
    {
      title: 'Search the Breeze 3 docs',
      description:
        'Searches the Breeze 3 guides and API reference. Returns the best matching passages, ' +
        'each with the path to pass to read_page. Works for questions and for exact API names.',
      inputSchema: {
        query: z.string().describe('A question, or an API name such as EntityManager.saveChanges.'),
        section: z.string().optional().describe(`Optional. Search only this section: ${sections}.`),
        limit: z.number().int().optional().describe(`How many passages to return, 1 to ${maxLimit}.`),
      },
      annotations,
    },
    async ({ query, section, limit }) => {
      if (!query.trim()) return failure('query is empty.');
      const result = await searchDocs(query, section ?? null, limit ?? 6);
      let output = result.warning ? `Note: ${result.warning}\n\n` : '';
      if (result.hits.length === 0) output += 'Nothing found. Try other words, or leave out the section.';
      for (const hit of result.hits)
        output += `## ${hit.headingPath}\nPath: ${displayPath(hit.path)}\nURL: ${hit.url}\n\n${hit.content}\n\n---\n\n`;
      return text(output);
    },
  );

  server.registerTool(
    'read_page',
    {
      title: 'Read a Breeze 3 docs page',
      description:
        'Returns a page of the Breeze 3 docs as Markdown, or one section of it. Long pages come in parts. ' +
        'For one method or topic, ask for its section: API pages are long, and a section is much shorter.',
      inputSchema: {
        path: z.string().describe('The path from search_docs or list_pages, e.g. guide/querying.'),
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
    async ({ path, section, part = 1 }) => {
      // A path straight from a URL, such as api/classes/EntityManager#savechanges, names a section too.
      const [pagePath = '', anchor] = path.split('#', 2);
      let wanted = pagePath.trim().replace(/^\/+|\/+$/g, '');
      if (wanted === homePath) wanted = '';
      const { rows } = await pool.query('SELECT url, markdown FROM doc_pages WHERE path = $1 OR path = $2 LIMIT 1', [
        wanted,
        `${wanted}/`,
      ]);
      const page = rows[0] as { url: string; markdown: string } | undefined;
      if (!page) return failure(`There is no page '${path}'. Use a path from search_docs or list_pages.`);

      let url = page.url;
      let markdown = page.markdown;
      const sectionName = section?.trim() || anchor?.trim();
      if (sectionName) {
        const found = findSection(page.markdown, sectionName);
        if (!found) {
          const contents = headings(page.markdown)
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
      return text(`URL: ${url}\n\n${body}${more}`);
    },
  );

  server.registerTool(
    'list_pages',
    {
      title: 'List the Breeze 3 docs pages',
      description: 'Lists the pages of the Breeze 3 docs with their paths. To find something, use search_docs.',
      inputSchema: {
        section: z.string().optional().describe(`Optional. List only this section: ${sections}.`),
      },
      annotations,
    },
    async ({ section }) => {
      const { rows } = await pool.query(
        `SELECT path, title FROM doc_pages WHERE coalesce($1, '') = '' OR section = $1 ORDER BY path`,
        [section ?? null],
      );
      return text(
        rows.length === 0
          ? 'No pages found.'
          : rows.map((p) => `- ${displayPath(p.path as string)}: ${p.title as string}`).join('\n'),
      );
    },
  );

  return server;
}

/** Answers one MCP request. Authentication has already happened. */
export async function handleMcp(request: Request, response: Response): Promise<void> {
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  response.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, request.body);
}
