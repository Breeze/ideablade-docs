// The chunker for source code files: LangChain's RecursiveCharacterTextSplitter with the
// separators of the file's language (classes and functions first, then blank lines, lines and
// words). Each chunk is embedded with the file's path, and its anchor is its lines as GitHub links
// them (L12-L40), so a search result links to the lines and read_page can return them alone.

import { RecursiveCharacterTextSplitter, type SupportedTextSplitterLanguage } from '@langchain/textsplitters';
import { languageOf } from '../site/code.ts';
import type { Chunker } from './types.ts';

const size = 1500;
const overlap = 200;

/** LangChain's separators for each language of site/code.ts that has some close enough. */
const splitterLanguages: Record<string, SupportedTextSplitterLanguage> = {
  ts: 'js', tsx: 'js', js: 'js', jsx: 'js', csharp: 'java', html: 'html', razor: 'html', xml: 'html',
};
const splitters = new Map<string, RecursiveCharacterTextSplitter>();
function splitterFor(path: string): RecursiveCharacterTextSplitter {
  const language = splitterLanguages[languageOf(path)];
  const key = language ?? '';
  let splitter = splitters.get(key);
  if (!splitter) {
    const options = { chunkSize: size, chunkOverlap: overlap };
    splitter = language
      ? RecursiveCharacterTextSplitter.fromLanguage(language, options)
      : new RecursiveCharacterTextSplitter(options);
    splitters.set(key, splitter);
  }
  return splitter;
}

export const codeChunker: Chunker = {
  name: 'code-1500',
  description: `Source files through RecursiveCharacterTextSplitter with the language's separators, ${size} characters, ${overlap} overlap; file path as context.`,
  async split(page) {
    const text = page.markdown;
    const texts = await splitterFor(page.path).splitText(text);
    // Chunks come in order and overlap, so each one starts after the previous one's start.
    let from = 0;
    return texts.map((found) => {
      const at = text.indexOf(found, from);
      const start = at >= 0 ? at : from;
      if (at >= 0) from = at + 1;
      // The splitter trims each chunk; give its first line back its indentation.
      const indent = text.slice(text.lastIndexOf('\n', start - 1) + 1, start);
      const content = at >= 0 && /^[ \t]*$/.test(indent) ? indent + found : found;
      const first = lineAt(text, start);
      const last = first + (content.match(/\n/g)?.length ?? 0);
      return { headingPath: page.path, anchor: first === last ? `L${first}` : `L${first}-L${last}`, content };
    });
  },
};

const lineAt = (text: string, offset: number) => (text.slice(0, offset).match(/\n/g)?.length ?? 0) + 1;

/** Lines first to last (from 1) of a file, from an anchor such as L12-L40, L12 or 12-40. */
export function lineRange(anchor: string): { first: number; last: number } | undefined {
  const match = /^L?(\d+)(?:-L?(\d+))?$/i.exec(anchor.trim().replace(/^.*#/, ''));
  if (!match) return undefined;
  const first = Number(match[1]);
  const last = Number(match[2] ?? match[1]);
  return first >= 1 && last >= first ? { first, last } : undefined;
}
