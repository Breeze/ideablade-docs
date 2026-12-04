// The MCP endpoint: three read-only tools over the store, across all its sources. Stateless: each
// request gets its own server and transport, so any instance can answer any request.
//
// The tools return Markdown, not JSON: it's what a model reads best, and JSON would escape every
// quote in the code samples.

import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { lineRange } from '../chunkers/code.ts';
import { pool } from '../db.ts';
import { languageOf } from '../site/code.ts';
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

const linesLabel = (range: { first: number; last: number } | undefined) =>
  !range ? 'whole file' : range.first === range.last ? `line ${range.first}` : `lines ${range.first} to ${range.last}`;

/** A code fence that the text can't end early: longer than any run of backticks in it. */
const fenced = (text: string, language: string) => {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${fence}${language}\n${text.replace(/\n$/, '')}\n${fence}`;
};

type ToolResult = ReturnType<typeof text> & { isError?: boolean };

/**
 * Logs each tool call when it ends: the tool, who called it, its arguments, whether it failed, how
 * long the answer is and how long it took. A failure's reason is what the model was told.
 */
function logged<Args>(tool: string, caller: string, handler: (args: Args) => Promise<ToolResult>) {
  return async (args: Args): Promise<ToolResult> => {
    const started = performance.now();
    const call = `${tool} by ${caller} ${JSON.stringify(args)}`;
    const ms = () => `${Math.round(performance.now() - started)} ms`;
    try {
      const result = await handler(args);
      const output = result.content[0]?.text ?? '';
      const outcome = result.isError ? `failed: ${output.split('\n')[0]}` : `${output.length.toLocaleString('en-US')} characters`;
      console.log(`[mcp] ${call}: ${outcome}, ${ms()}`);
      return result;
    } catch (error) {
      console.log(`[mcp] ${call}: threw ${error instanceof Error ? error.message : String(error)}, ${ms()}`);
      throw error;
    }
  };
}

/** What the assistant is told at the start: the sources, and how to use the tools. */
function instructions(sources: Source[]): string {
  const list = sources
    .map((s) => `- ${s.name}${s.includeCode ? ' (with its code)' : ''}${s.description ? `: ${s.description}` : ''}`)
    .join('\n');
  const code = sources.some((s) => s.includeCode)
    ? `

The sources marked "with its code" include their repository's source files. When the docs don't
answer a question, or you need the code itself, search it with search_code, and read a file, or
just some of its lines, with read_page.`
    : '';
  return `Documentation of IdeaBlade's libraries, from these sources:
${list || '- (none yet)'}

Check these docs first: before relying on what you remember, and before reading these projects'
code, local or on GitHub. That includes questions about how a library is used in an application:
the docs have examples, and link the files of the sample apps that do each thing. Start with
search_docs, which searches every source unless you name one, then call read_page for the full
text of a page, or of just the section a passage came from.${code}`;
}

async function createServer(caller: string): Promise<McpServer> {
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
    logged('search_docs', caller, async ({ query, source: sourceName, section, limit }) => {
      if (!query.trim()) return failure('query is empty.');
      const { source, error } = resolve(sourceName);
      if (error) return error;
      const scope = { sourceId: source?.id ?? null, section: section ?? null, code: false };
      const result = await searchDocs(query, scope, limit ?? 6);
      let output = result.warning ? `Note: ${result.warning}\n\n` : '';
      if (result.hits.length === 0) output += 'Nothing found. Try other words, or leave out the source or section.';
      for (const hit of result.hits)
        output +=
          `## ${hit.headingPath}\nSource: ${hit.source}\nPath: ${displayPath(hit.path)}\nURL: ${hit.url}\n\n` +
          `${hit.content}\n\n---\n\n`;
      return text(output);
    }),
  );

  const codeSources = sources.filter((s) => s.includeCode).map((s) => `"${s.name}"`);
  server.registerTool(
    'search_code',
    {
      title: 'Search the IdeaBlade source code',
      description:
        `Searches the source files of the sources that include their code (${codeSources.join(', ') || 'none yet'}), ` +
        'not the docs: use search_docs first. Returns the best matching passages, each with its file, its lines, ' +
        'and the path and lines to pass to read_page. Works for questions and for exact names.',
      inputSchema: {
        query: z.string().describe('A question, or a name such as createValidationService or StaffingResource.'),
        source: z.string().optional().describe(`Optional. Only this source: ${codeSources.join(', ') || 'none yet'}.`),
        section: z
          .string()
          .optional()
          .describe('Optional. Search only this folder of a source: the first part of a path, such as client.'),
        limit: z.number().int().optional().describe(`How many passages to return, 1 to ${maxLimit}.`),
      },
      annotations,
    },
    logged('search_code', caller, async ({ query, source: sourceName, section, limit }) => {
      if (!query.trim()) return failure('query is empty.');
      const { source, error } = resolve(sourceName);
      if (error) return error;
      if (source && !source.includeCode)
        return failure(`${source.name} doesn't include its code. Sources with code: ${codeSources.join(', ') || 'none'}.`);
      const scope = { sourceId: source?.id ?? null, section: section ?? null, code: true };
      const result = await searchDocs(query, scope, limit ?? 6);
      let output = result.warning ? `Note: ${result.warning}\n\n` : '';
      if (result.hits.length === 0) output += 'Nothing found. Try other words, or leave out the source or section.';
      for (const hit of result.hits) {
        const lines = hit.url.slice(hit.url.lastIndexOf('#') + 1);
        output +=
          `## ${hit.path} (${linesLabel(lineRange(lines))})\nSource: ${hit.source}\n` +
          `Path: ${hit.path}#${lines}\nURL: ${hit.url}\n\n${fenced(hit.content, languageOf(hit.path))}\n\n---\n\n`;
      }
      return text(output);
    }),
  );

  server.registerTool(
    'read_page',
    {
      title: 'Read an IdeaBlade docs page',
      description:
        'Returns a page of the documentation as Markdown, or one section of it; or a source code file, or some ' +
        'of its lines. Long pages come in parts. For one method or topic, ask for its section: API pages are ' +
        'long, and a section is much shorter.',
      inputSchema: {
        path: z
          .string()
          .describe('The path from search_docs, search_code or list_pages, e.g. guide/querying, or client/src/main.ts#L10-L40.'),
        source: z
          .string()
          .optional()
          .describe(`The page's source, as search_docs and list_pages show it: ${sourceNames}. Needed when the path is in more than one.`),
        section: z
          .string()
          .optional()
          .describe(
            'Optional. Only this section: the anchor after # in a search_docs URL (e.g. savechanges), ' +
              'or a heading (e.g. saveChanges()). In a code file, lines such as L10-L40. Without it, the whole page.',
          ),
        part: z.number().int().optional().describe('Which part of a long page or section to return, starting at 1.'),
      },
      annotations,
    },
    logged('read_page', caller, async ({ path, source: sourceName, section, part = 1 }) => {
      const { source, error } = resolve(sourceName);
      if (error) return error;
      // A path straight from a URL, such as api/classes/EntityManager#savechanges, names a section too.
      const [pagePath = '', anchor] = path.split('#', 2);
      let wanted = pagePath.trim().replace(/^\/+|\/+$/g, '');
      if (wanted === homePath) wanted = '';
      const { rows } = await pool.query(
        `SELECT p.url, p.markdown, p.is_code AS "isCode", s.name AS source, s.kind
         FROM doc_pages p JOIN sources s ON s.id = p.source_id
         WHERE (p.path = $1 OR p.path = $2) AND ($3::int IS NULL OR p.source_id = $3)
         ORDER BY lower(s.name), p.path`,
        [wanted, `${wanted}/`, source?.id ?? null],
      );
      type Found = { url: string; markdown: string; isCode: boolean; source: string; kind: SourceKind };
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

      const sectionName = section?.trim() || anchor?.trim();
      if (page.isCode) {
        const lines = page.markdown.split('\n');
        if (lines.at(-1) === '') lines.pop();
        const range = sectionName ? lineRange(sectionName) : undefined;
        if (sectionName && !range)
          return failure(`In a code file, a section is a line or lines, such as L10 or L10-L40, not '${sectionName}'.`);
        const first = range?.first ?? 1;
        const last = Math.min(range?.last ?? lines.length, lines.length);
        if (first > lines.length) return failure(`'${wanted}' has ${lines.length} lines.`);
        const anchorOf = range ? `#L${first}${last > first ? `-L${last}` : ''}` : '';
        const body = lines.slice(first - 1, last).join('\n');
        const parts = Math.max(1, Math.ceil(body.length / partLength));
        if (part < 1 || part > parts) return failure(`'${path}' has ${parts} part(s).`);
        const more = part < parts ? `\n\n(Part ${part} of ${parts}. Call read_page with part ${part + 1} for more.)` : '';
        return text(
          `Source: ${page.source}\nURL: ${page.url}${anchorOf}\n` +
            `${range ? linesLabel({ first, last }) : `${lines.length} lines`}${range ? ` of ${lines.length}` : ''}\n\n` +
            `${fenced(body.slice((part - 1) * partLength, part * partLength), languageOf(wanted))}${more}`,
        );
      }

      let url = page.url;
      let markdown = page.markdown;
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
    }),
  );

  server.registerTool(
    'list_pages',
    {
      title: 'List the IdeaBlade docs pages',
      description:
        'Lists the pages of each source with their paths, or the code files of the sources that include their code. ' +
        'To find something, use search_docs or search_code.',
      inputSchema: {
        source: sourceParameter,
        section: sectionParameter('List'),
        files: z.boolean().optional().describe('Optional. true to list the code files instead of the docs pages.'),
      },
      annotations,
    },
    logged('list_pages', caller, async ({ source: sourceName, section, files = false }) => {
      const { source, error } = resolve(sourceName);
      if (error) return error;
      const { rows } = await pool.query(
        `SELECT s.name AS source, p.path, p.title FROM doc_pages p JOIN sources s ON s.id = p.source_id
         WHERE (coalesce($1, '') = '' OR p.section = $1) AND ($2::int IS NULL OR p.source_id = $2) AND p.is_code = $3
         ORDER BY lower(s.name), p.path`,
        [section ?? null, source?.id ?? null, files],
      );
      if (rows.length === 0) return text(files ? 'No code files found.' : 'No pages found.');
      let output = '';
      let current: string | undefined;
      for (const page of rows as { source: string; path: string; title: string }[]) {
        if (page.source !== current) output += `${current === undefined ? '' : '\n'}## ${(current = page.source)}\n\n`;
        output += files ? `- ${page.path}\n` : `- ${displayPath(page.path)}: ${page.title}\n`;
      }
      return text(output.trimEnd());
    }),
  );

  return server;
}

/** Answers one MCP request. Authentication has already happened. */
export async function handleMcp(request: Request, response: Response): Promise<void> {
  const server = await createServer(request.caller?.user.email ?? 'unknown');
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  response.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(request, response, request.body);
}
