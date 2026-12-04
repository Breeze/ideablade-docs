// The .NET server's chunker (Chunker.cs), as the baseline.
//
// Splits a page along its headings. A heading with everything below it stays together when it
// fits, so a method keeps its parameters, return value and remarks. Otherwise its own text is one
// chunk (or more) and its subheadings are split in the same way.

import { render, type Page, type Section } from '../site/extract.ts';
import type { Chunk, Chunker } from './types.ts';

export function headingChunker(name: string, maxLength: number, minLength: number): Chunker {
  return {
    name,
    description: `Heading subtrees of up to ${maxLength} characters; a subtree under ${minLength} joins its parent. No overlap.`,
    async split(page) {
      return splitByHeadings(page, maxLength, minLength);
    },
  };
}

/** A list of links to other pages looks relevant to a search, but answers nothing. */
export const searchableSections = (page: Page) => page.sections.filter((s) => s.heading !== 'See also');

function splitByHeadings(page: Page, maxLength: number, minLength: number): Chunk[] {
  const sections = searchableSections(page);
  const chunks: Chunk[] = [];
  for (let i = 0; i < sections.length; i = subtreeEnd(sections, i))
    add(sections, i, sections[i]!.heading === page.title ? '' : page.title, chunks);
  return chunks;

  function add(sections: Section[], index: number, parentPath: string, chunks: Chunk[]) {
    const section = sections[index]!;
    const path = parentPath ? `${parentPath} > ${section.heading}` : section.heading;
    const end = subtreeEnd(sections, index);

    const subtree = [...section.blocks, ...sections.slice(index + 1, end).flatMap(render)].join('\n\n');
    if (subtree.length <= maxLength) {
      if (subtree.length > 0) chunks.push({ headingPath: path, anchor: section.anchor, content: subtree });
      return;
    }

    const own = pack(section.blocks, maxLength);
    const rest: Chunk[] = [];
    for (let child = index + 1; child < end; child = subtreeEnd(sections, child)) {
      // A heading with a line or two below it, such as one parameter of a long method, says
      // little alone. It joins the text of the heading above it.
      const text = sections.slice(child, subtreeEnd(sections, child)).flatMap(render).join('\n\n');
      const last = own.length - 1;
      if (text.length < minLength && last >= 0 && own[last]!.length + 2 + text.length <= maxLength)
        own[last] = `${own[last]}\n\n${text}`;
      else add(sections, child, path, rest);
    }
    chunks.push(...own.map((content) => ({ headingPath: path, anchor: section.anchor, content })), ...rest);
  }
}

export function subtreeEnd(sections: Section[], index: number): number {
  let end = index + 1;
  while (end < sections.length && sections[end]!.level > sections[index]!.level) end++;
  return end;
}

/** Fills chunks with whole blocks, splitting only a block that can't fit in one. */
export function pack(blocks: string[], maxLength: number): string[] {
  const result: string[] = [];
  let current = '';
  for (const block of blocks.flatMap((b) => splitBlock(b, maxLength))) {
    if (current && current.length + 2 + block.length > maxLength) {
      result.push(current);
      current = '';
    }
    current = current ? `${current}\n\n${block}` : block;
  }
  if (current) result.push(current);
  return result;
}

function splitBlock(block: string, maxLength: number): string[] {
  if (block.length <= maxLength) return [block];
  let lines = block.split('\n');
  // Each part of a code block is fenced again, so that it still reads as code.
  let [open, close] = ['', ''];
  if (lines[0]!.startsWith('```')) {
    [open, close] = [`${lines[0]}\n`, `\n${lines.at(-1)}`];
    lines = lines.slice(1, -1);
  }
  const parts: string[] = [];
  let part = '';
  for (const line of lines) {
    if (part && open.length + part.length + 1 + line.length + close.length > maxLength) {
      parts.push(open + part + close);
      part = '';
    }
    part = part ? `${part}\n${line}` : line;
  }
  parts.push(open + part + close);
  return parts;
}
