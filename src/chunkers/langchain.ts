// Chunkers built from LangChain's RecursiveCharacterTextSplitter. For Markdown it cuts at headings
// first, then at code fences, rules, paragraphs, lines and words, and neighbouring chunks share
// `overlap` characters.

import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import { render } from '../site/extract.ts';
import { searchableSections } from './heading.ts';
import type { Chunk, Chunker } from './types.ts';

const markdownSplitter = (chunkSize: number, chunkOverlap: number) =>
  RecursiveCharacterTextSplitter.fromLanguage('markdown', { chunkSize, chunkOverlap });

/**
 * LangChain's default way: the whole page, split by size. Each chunk is embedded with its page
 * title only. It also gets the anchor of the section it starts in (of level 3 or above), which
 * isn't embedded: search results link to it, and read_page can return that section alone.
 */
export function recursiveChunker(name: string, size: number, overlap: number): Chunker {
  const splitter = markdownSplitter(size, overlap);
  return {
    name,
    description: `Whole page through RecursiveCharacterTextSplitter (markdown), ${size} characters, ${overlap} overlap; page title as context.`,
    async split(page) {
      const sections = searchableSections(page);
      // Where each section starts in the joined Markdown, and the anchor of the nearest heading of
      // level 2 or 3 at or before it: in the API reference that's the member (### saveChanges()),
      // not its Parameters or Returns, which are too small to read alone.
      const starts: { offset: number; anchor: string | null }[] = [];
      let offset = 0;
      let anchor: string | null = null;
      for (const section of sections) {
        if (section.level <= 3) anchor = section.anchor ?? anchor;
        starts.push({ offset, anchor });
        offset += render(section).join('\n\n').length + 2;
      }
      const markdown = sections.flatMap(render).join('\n\n');
      const texts = await splitter.splitText(markdown);

      // Chunks come in order and overlap, so each one starts after the previous one's start.
      let from = 0;
      return texts.map((content) => {
        const at = markdown.indexOf(content, from);
        if (at >= 0) from = at + 1;
        const position = at >= 0 ? at : from;
        const section = starts.findLast((s) => s.offset <= position);
        return { headingPath: page.title, anchor: section?.anchor ?? null, content };
      });
    },
  };
}

/**
 * LangChain's usual recipe for Markdown: split by heading first (what MarkdownHeaderTextSplitter
 * does in Python), then split each long section by size. Every section is its own chunk, however
 * short, and each chunk knows its full heading path.
 */
export function sectionRecursiveChunker(name: string, size: number, overlap: number): Chunker {
  const splitter = markdownSplitter(size, overlap);
  return {
    name,
    description: `Each heading section alone, then RecursiveCharacterTextSplitter at ${size} characters with ${overlap} overlap; heading path as context.`,
    async split(page) {
      const chunks: Chunk[] = [];
      const path: string[] = [];
      for (const section of searchableSections(page)) {
        path.length = section.level - 1;
        path[section.level - 1] = section.heading;
        if (section.blocks.length === 0) continue;
        const headings = path.filter(Boolean);
        if (headings[0] !== page.title) headings.unshift(page.title);
        const headingPath = headings.join(' > ');
        for (const content of await splitter.splitText(section.blocks.join('\n\n')))
          chunks.push({ headingPath, anchor: section.anchor, content });
      }
      return chunks;
    },
  };
}
