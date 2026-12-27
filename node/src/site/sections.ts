// One section of a stored page, for read_page: a heading and everything under it, up to the next
// heading of the same or a higher level. A section is named by its anchor on the site (the part
// after # in a search result's URL) or by its heading's text.
//
// Pages are stored as Markdown without heading ids, so anchors are rebuilt from the headings the
// way the source's site makes them. For VitePress, checked against all 5,853 anchors on the Breeze
// 3 site (2026-12-04), duplicates (parameters, parameters-1, ...) included. DocFX's ids hold a
// member's full signature and can't be rebuilt, so the extractor writes them after the heading:
// ### Name {#id}.

import type { SourceKind } from './kinds.ts';

export type Heading = { level: number; text: string; anchor: string; start: number };

/** How each kind of source makes an anchor from a heading's plain text, before duplicates are numbered. */
export const slugifiers: Record<SourceKind, (text: string) => string> = {
  site: vitepressSlug,
  github: githubSlug,
};

/** VitePress's slugify (@mdit-vue/shared). */
function vitepressSlug(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[\u0000-\u001f]/g, '')
    .replace(/[\s~`!@#$%^&*()\-_+=[\]{}|\\;:"'“”‘’<>,.?/]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^(\d)/, '_$1')
    .toLowerCase();
}

/**
 * GitHub's (github-slugger): lower case, without punctuation other than - and _, and a dash for
 * each space.
 */
function githubSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/** A heading's text as the site shows it: no link targets, escapes, code marks or emphasis. */
export const plain = (heading: string) =>
  heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\\(.)/g, '$1')
    .replace(/[`*]/g, '');

/** The page's headings in order, outside code blocks, each with its anchor. */
export function headings(markdown: string, kind: SourceKind): Heading[] {
  const slugify = slugifiers[kind];
  const result: Heading[] = [];
  const seen = new Map<string, number>();
  let fenced = false;
  let offset = 0;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : /^(#{1,6}) (.+)$/.exec(line);
    if (match) {
      const [, title, id] = /^(.*?)(?: \{#([^{}\s]+)\})?$/.exec(match[2]!.trim())!;
      const text = plain(title!);
      if (id) {
        result.push({ level: match[1]!.length, text, anchor: id, start: offset });
        offset += line.length + 1;
        continue;
      }
      const base = slugify(text);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      result.push({ level: match[1]!.length, text, anchor: count === 0 ? base : `${base}-${count}`, start: offset });
    }
    offset += line.length + 1;
  }
  return result;
}

/**
 * The section named by an anchor (with or without #) or a heading's text, whichever matches
 * first: anchors exactly, then headings without regard to case or a trailing "()". Undefined if
 * none does.
 */
export function findSection(
  markdown: string,
  name: string,
  kind: SourceKind,
): { heading: Heading; text: string } | undefined {
  const all = headings(markdown, kind);
  const wanted = name.trim().replace(/^.*#/, '');
  const loose = (text: string) => text.toLowerCase().replace(/\(\)$/, '').trim();
  const index = [
    all.findIndex((h) => h.anchor.toLowerCase() === wanted.toLowerCase()),
    all.findIndex((h) => loose(h.text) === loose(wanted)),
  ].find((i) => i >= 0);
  if (index === undefined) return undefined;

  const heading = all[index]!;
  const next = all.slice(index + 1).find((h) => h.level <= heading.level);
  return { heading, text: markdown.slice(heading.start, next?.start ?? markdown.length).trimEnd() };
}
