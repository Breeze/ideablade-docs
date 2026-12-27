// Turns a page of a VitePress site, or of a DocFX API reference published with one, into Markdown,
// divided into its heading sections. The VitePress rules came from the retired .NET server (HtmlToMarkdown.cs and PageExtractor.cs).

import { createHash } from 'node:crypto';
import { gfm } from '@joplin/turndown-plugin-gfm';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';

/** A heading and what follows it, up to the next heading of any level. */
export type Section = { level: number; heading: string; anchor: string | null; blocks: string[] };

/** Marks a heading's id in a page's Markdown, where it can't be rebuilt from the text (see sections.ts). */
const withId = (section: Section) => (section.anchor ? { ...section, heading: `${section.heading} {#${section.anchor}}` } : section);

export type Page = {
  path: string;
  url: string;
  title: string;
  /** The first part of the path, such as guide or api; home for the home page. */
  section: string;
  markdown: string;
  sections: Section[];
  /** A source code file: markdown is its text as it is, and it has no sections. */
  isCode?: boolean;
};

type Element = ReturnType<typeof parseHTML>['document']['body'];

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '*',
  hr: '',
});
turndown.use(gfm);
// Turndown's own rule, with "- " and "1. " instead of padding to four characters: the same as
// the .NET output, and shorter.
turndown.addRule('listItem', {
  filter: 'li',
  replacement(content, node, options) {
    const parent = node.parentNode as HTMLElement;
    let prefix = `${options.bulletListMarker} `;
    if (parent.nodeName === 'OL') {
      const start = parent.getAttribute('start');
      const index = Array.prototype.indexOf.call(parent.children, node);
      prefix = `${start ? Number(start) + index : index + 1}. `;
    }
    const isParagraph = /\n$/.test(content);
    content = content.replace(/^\n+|\n+$/g, '') + (isParagraph ? '\n' : '');
    return prefix + content.replace(/\n/gm, `\n${' '.repeat(prefix.length)}`) + (node.nextSibling ? '\n' : '');
  },
});
// The Markdown is searched and read as text, where "Promise\<T\>" and "my\_name" only get in the way.
turndown.escape = (text: string) => text;

export function parse(html: string) {
  return parseHTML(html).document;
}

/** The page's content, or null if it isn't a documentation page. */
export function extract(document: ReturnType<typeof parse>, url: URL, path: string): Page | null {
  // The home page has its content in .VPHome, every other page in .vp-doc. The home page can have
  // a .vp-doc inside .VPHome too, so look for the outer one first.
  const vitepress = (document.querySelector('.VPHome') ?? document.querySelector('main .vp-doc')) as Element | null;
  // DocFX marks what a page is about with data-uid, empty on its conceptual pages.
  const docfx = vitepress ? null : (document.querySelector('main article[data-uid]') as Element | null);
  const root = vitepress ?? docfx;
  if (!root) return null;
  if (docfx) cleanDocfx(docfx);
  clean(root, url);

  const sections: Section[] = [];
  let current: Section | null = null;
  const walk = (element: Element) => {
    for (const child of [...element.children] as Element[]) {
      if (/^H[1-6]$/.test(child.tagName)) {
        if (current) sections.push(current);
        current = { level: Number(child.tagName[1]), heading: headingText(child), anchor: child.id || null, blocks: [] };
      } else if (child.querySelector('h1, h2, h3, h4, h5, h6')) {
        walk(child);
      } else if (current) {
        // What comes before the first heading is TypeDoc's breadcrumb.
        current.blocks.push(...blocks(turndown.turndown(child.outerHTML)));
      }
    }
  };
  walk(root);
  if (current) sections.push(current);
  if (sections.length === 0) return null;

  const title = (sections.find((s) => s.level === 1) ?? sections[0]!).heading;
  return {
    path,
    url: url.href,
    title,
    section: path.includes('/') && path.indexOf('/') > 0 ? path.slice(0, path.indexOf('/')) : 'home',
    // DocFX's ids hold a member's full signature. They are only in the page's text, for read_page:
    // in the sections, which become passages, they would only get in the way of a search.
    markdown: sections.flatMap((s) => render(docfx ? withId(s) : s)).join('\n\n'),
    sections,
  };
}

export const render = (section: Section): string[] => [`${'#'.repeat(section.level)} ${section.heading}`, ...section.blocks];

export const hash = (text: string) => createHash('sha256').update(text).digest('hex');

/** Makes a DocFX page look like the others: lists for its definition lists, and languages on its code. */
function cleanDocfx(root: Element) {
  // The members every object has, and the links to the source, which change with its lines.
  for (const e of root.querySelectorAll('.inheritedMembers, .header-action')) e.remove();

  for (const code of root.querySelectorAll('pre > code[class*="lang-"]')) {
    const language = [...code.classList].find((c) => c.startsWith('lang-'))!.slice('lang-'.length);
    const div = root.ownerDocument.createElement('div');
    div.className = `language-${language}`;
    const pre = code.parentElement!;
    pre.replaceWith(div);
    div.append(pre);
  }

  // Parameters, return values and a namespace's types: each term with its description.
  for (const dl of root.querySelectorAll('dl')) {
    const ul = root.ownerDocument.createElement('ul');
    let item: Element | null = null;
    for (const child of [...dl.children] as Element[]) {
      if (child.tagName === 'DT' || !item) {
        item = root.ownerDocument.createElement('li') as Element;
        ul.append(item);
        item.append(...child.childNodes);
      } else if (child.textContent.trim()) {
        const only = child.children.length === 1 && child.firstElementChild!.tagName === 'P' ? child.firstElementChild! : child;
        item.append(': ', ...only.childNodes);
      }
    }
    dl.replaceWith(ul);
  }
}

/** Removes what is only there for show, and makes the rest convert cleanly. */
function clean(root: Element, url: URL) {
  for (const e of root.querySelectorAll('script, style, button, svg, input, hr, .header-anchor, .line-numbers-wrapper, span.lang'))
    e.remove();

  // TypeDoc strikes out the headings of what is deprecated, and the ~~ would end up in titles and
  // heading paths.
  for (const e of root.querySelectorAll('h1 s, h2 s, h3 s, h4 s, h5 s, h6 s, h1 del, h2 del, h3 del, h4 del, h5 del, h6 del'))
    e.replaceWith(...e.childNodes);

  for (const a of root.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href')!;
    // A chunk is read elsewhere, so every link, even one within the page, gets a full address.
    const absolute = new URL(href, url).href;
    // A link to a commit changes with every publish, which would make every API page look changed.
    if (/^https:\/\/github\.com\/[^/]+\/[^/]+\/(blob|tree)\/[0-9a-f]{40}\//.test(absolute)) a.replaceWith(...a.childNodes);
    else a.setAttribute('href', absolute);
  }
  for (const p of root.querySelectorAll('p'))
    if (p.textContent.trimStart().startsWith('Defined in:')) p.remove();

  // A code group shows its blocks as tabs; put each tab's label above its block.
  for (const group of root.querySelectorAll('.vp-code-group')) {
    const labels = [...group.querySelectorAll('.tabs label')].map((l) => l.textContent.trim());
    const codes = [...group.querySelectorAll('.blocks > div')];
    labels.forEach((label, i) => {
      const code = codes[i];
      if (!code) return;
      const p = root.ownerDocument.createElement('p');
      p.textContent = `${label}:`;
      code.before(p);
    });
    group.querySelector('.tabs')?.remove();
  }

  // Take out the syntax highlighting, and move the language to where Turndown looks for it.
  for (const pre of root.querySelectorAll('pre')) {
    const language = [...(pre.closest("div[class*='language-']")?.classList ?? [])]
      .find((c) => c.startsWith('language-') && c !== 'language-');
    const code = root.ownerDocument.createElement('code');
    code.textContent = (pre.querySelector('code') ?? pre).textContent.trimEnd();
    if (language) code.className = language;
    pre.textContent = '';
    pre.appendChild(code);
  }

  // The two halves of the home page heading are only apart on screen.
  for (const name of root.querySelectorAll('h1 .name')) name.textContent += ' ';
}

function headingText(heading: Element) {
  return turndown.turndown(heading.innerHTML).replaceAll('​', '').replace(/\s+/g, ' ').trim();
}

/** Splits Markdown at blank lines that aren't inside a code block, so the chunker can keep blocks whole. */
export function blocks(markdown: string): string[] {
  const result: string[] = [];
  let current: string[] = [];
  let fenced = false;
  for (const line of markdown.replaceAll('​', '').split('\n')) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    if (!fenced && line.trim() === '') {
      if (current.length) result.push(current.join('\n'));
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length) result.push(current.join('\n'));
  return result.map((b) => b.trimEnd()).filter((b) => b.trim().length > 0);
}
