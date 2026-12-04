import { headingChunker } from './heading.ts';
import { recursiveChunker, sectionRecursiveChunker } from './langchain.ts';
import type { Chunker } from './types.ts';

/** Every chunker that can be indexed and compared. Names are stored with the chunks. */
export const chunkers: Chunker[] = [
  headingChunker('heading', 4000, 300),
  headingChunker('heading-1500', 1500, 300),
  recursiveChunker('recursive-1500', 1500, 200),
  sectionRecursiveChunker('section-1000', 1000, 150),
];

export function getChunker(name: string): Chunker {
  const chunker = chunkers.find((c) => c.name === name);
  if (!chunker) throw new Error(`Unknown chunker "${name}". Choose one of: ${chunkers.map((c) => c.name).join(', ')}.`);
  return chunker;
}
