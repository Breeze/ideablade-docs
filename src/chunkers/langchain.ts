// Chunkers built from LangChain's RecursiveCharacterTextSplitter. For Markdown it cuts at headings
// first, then at code fences, rules, paragraphs, lines and words, and neighbouring chunks share
// `overlap` characters.

import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import { render } from '../site/extract.ts';
import { searchableSections } from './heading.ts';
import type { Chunk, Chunker } from './types.ts';

const markdownSplitter = (chunkSize: number, chunkOverlap: number) =>
  RecursiveCharacterTextSplitter.fromLanguage('markdown', { chunkSize, chunkOverlap });

/** LangChain's default way: the whole page, split by size. Each chunk only knows its page title. */
export function recursiveChunker(name: string, size: number, overlap: number): Chunker {
  const splitter = markdownSplitter(size, overlap);
  return {
    name,
    description: `Whole page through RecursiveCharacterTextSplitter (markdown), ${size} characters, ${overlap} overlap; page title as context.`,
    async split(page) {
      const markdown = searchableSections(page).flatMap(render).join('\n\n');
      const texts = await splitter.splitText(markdown);
      return texts.map((content) => ({ headingPath: page.title, anchor: null, content }));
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
