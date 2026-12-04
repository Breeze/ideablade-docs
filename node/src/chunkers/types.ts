import type { Page } from '../site/extract.ts';

export type Chunk = {
  /** "Page title > Heading > Subheading": says what a short passage is about. */
  headingPath: string;
  anchor: string | null;
  content: string;
};

/** What gets embedded, searched by the reranker, and fused by LangChain: headings, then text. */
export const chunkText = (chunk: Pick<Chunk, 'headingPath' | 'content'>) => `${chunk.headingPath}\n\n${chunk.content}`;

export type Chunker = {
  name: string;
  description: string;
  split(page: Page): Promise<Chunk[]>;
};
