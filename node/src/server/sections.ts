// One section of a stored page, for read_page: a heading and everything under it, up to the next
// heading of the same or a higher level. A section is named by its anchor on the site (the part
// after # in a search result's URL) or by its heading's text.
//
// Pages are stored as Markdown without heading ids, so anchors are rebuilt from the headings the
// way VitePress makes them. Checked against all 5,853 anchors on the site (2026-12-04), duplicates
// (parameters, parameters-1, ...) included.

export type Heading = { level: number; text: string; anchor: string; start: number };

/** VitePress's slugify (@mdit-vue/shared), applied to a heading's plain text. */
export function slugify(text: string): string {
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

/** A heading's text as the site shows it: no link targets, escapes, code marks or emphasis. */
const plain = (heading: string) =>
  heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\\(.)/g, '$1')
    .replace(/[`*]/g, '');

/** The page's headings in order, outside code blocks, each with its anchor. */
export function headings(markdown: string): Heading[] {
  const result: Heading[] = [];
  const seen = new Map<string, number>();
  let fenced = false;
  let offset = 0;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const match = fenced ? null : /^(#{1,6}) (.+)$/.exec(line);
    if (match) {
      const text = plain(match[2]!.trim());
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
export function findSection(markdown: string, name: string): { heading: Heading; text: string } | undefined {
  const all = headings(markdown);
  const wanted = name.trim().replace(/^.*#/, '');
  const loose = (text: string) => text.toLowerCase().replace(/\(\)$/, '').trim();
  const index = [
    all.findIndex((h) => h.anchor === wanted.toLowerCase()),
    all.findIndex((h) => loose(h.text) === loose(wanted)),
  ].find((i) => i >= 0);
  if (index === undefined) return undefined;

  const heading = all[index]!;
  const next = all.slice(index + 1).find((h) => h.level <= heading.level);
  return { heading, text: markdown.slice(heading.start, next?.start ?? markdown.length).trimEnd() };
}
