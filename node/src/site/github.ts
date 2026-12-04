// Reads Markdown files in a GitHub repository, starting from one (usually the README) and following
// its links to other Markdown files in the same repository, branch and folder (or below it). A
// link to a folder is followed to its README.md, as GitHub shows it.
//
// Files come from raw.githubusercontent.com, so a public repository needs no token. Each page
// links to the file on github.com, and its anchors are made the way GitHub makes them.

import { config } from '../config.ts';
import { mapLimit } from './crawl.ts';
import { blocks, render, type Page, type Section } from './extract.ts';
import { headings, plain } from './sections.ts';

type File = { owner: string; repo: string; ref: string; path: string };

const markdownFile = /\.md$/i;
const fence = /^\s*(```|~~~)/;
const headingLine = /^(#{1,6}) (.+)$/;
/** [text](target "title") and ![alt](target): group 1 is up to the target, group 2 the target. */
const inlineLink = /(!?\[[^\]\n]*\]\(\s*)<?([^)\s>]+)>?/g;
/** [label]: target */
const referenceLink = /^(\s{0,3}\[[^\]\n]+\]:\s*)<?([^\s>]+)>?/;
const htmlLink = /(<(?:a|img)\b[^>]*?\b(?:href|src)=")([^"]+)/gi;

/**
 * The file a github.com address points at: https://github.com/owner/repo/blob/branch/path.md, or
 * https://github.com/owner/repo for the README of the default branch. The branch is one segment
 * of the path, so a branch with a slash in its name won't do. Throws with a message for the admin.
 */
export function parseGitHubUrl(url: URL): File {
  const [owner, repo, blob, ref, ...rest] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (owner && repo && !blob) return { owner, repo, ref: 'HEAD', path: 'README.md' };
  const path = rest.join('/');
  if (!owner || !repo || blob !== 'blob' || !ref || !markdownFile.test(path))
    throw new Error(
      'A GitHub URL must point at a Markdown file, such as https://github.com/owner/repo/blob/main/README.md, ' +
        'or at a repository.',
    );
  return { owner, repo, ref, path };
}

const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');
const blobUrl = (file: File) => `https://github.com/${file.owner}/${file.repo}/blob/${file.ref}/${encodePath(file.path)}`;
const rawUrl = (file: File) =>
  `https://raw.githubusercontent.com/${file.owner}/${file.repo}/${file.ref}/${encodePath(file.path)}`;

export async function crawlGitHub(
  entryUrl: string,
  onProgress: (pages: number) => void = () => {},
  signal?: AbortSignal,
): Promise<Page[]> {
  const entry = parseGitHubUrl(new URL(entryUrl));
  const folder = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/') + 1) : '';
  const repo = { ...entry, folder };

  const seen = new Set([entry.path]);
  const pages = new Map<string, Page>();
  let level: Target[] = [{ path: entry.path, optional: false }];
  while (level.length > 0) {
    signal?.throwIfAborted();
    const fetched = await mapLimit(level, config.crawlConcurrency, (target) => fetchFile(repo, target, signal));
    for (const { page } of fetched) if (page) pages.set(page.path, page);
    onProgress(pages.size);

    level = fetched.flatMap((f) => f.links).filter((link) => !seen.has(link.path) && seen.add(link.path));
    if (seen.size > config.maxPages) throw new Error(`The repository has more than ${config.maxPages} Markdown files.`);
  }

  if (!pages.has('')) throw new Error(`${entryUrl} has no content.`);
  return [...pages.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

type Repo = File & { folder: string };
/** A file to read. An optional one is a guess (a folder's README.md), so its absence isn't a dead link. */
type Target = { path: string; optional: boolean };

async function fetchFile(repo: Repo, target: Target, signal?: AbortSignal): Promise<{ page: Page | null; links: Target[] }> {
  const file = { ...repo, path: target.path };
  const markdown = await download(file, target.optional || target.path !== repo.path, signal);
  if (markdown === null) {
    if (!target.optional) console.warn(`Dead link in ${repo.owner}/${repo.repo}: ${blobUrl(file)}`);
    return { page: null, links: [] };
  }
  const links: Target[] = [];
  const rewritten = rewriteLinks(markdown, blobUrl(file), (url) => {
    const target = linkTarget(repo, url);
    if (target) links.push(target);
  });
  return { page: toPage(repo, file, rewritten), links };
}

/** Null if there is no such file and `mayBeMissing`. Network errors and server errors are retried twice. */
async function download(file: File, mayBeMissing: boolean, signal?: AbortSignal): Promise<string | null> {
  const url = rawUrl(file);
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(30_000);
      const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (response.status === 404 && mayBeMissing) return null;
      if (response.status === 404) throw new Error(`${blobUrl(file)} was not found. Is the repository public?`);
      if (response.status >= 500 && attempt < 3) continue;
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      return await response.text();
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt >= 3 || (error as Error).message.includes('was not found'))
        throw new Error(`Could not read ${url}: ${(error as Error).message}`, { cause: error });
    }
  }
}

/** The Markdown file a link leads to, if it is in the same repository, branch and folder. */
function linkTarget(repo: Repo, url: URL): Target | null {
  if (url.host !== 'github.com') return null;
  const [owner, name, kind, ref, ...rest] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  if (owner?.toLowerCase() !== repo.owner.toLowerCase() || name?.toLowerCase() !== repo.repo.toLowerCase()) return null;
  if ((kind !== 'blob' && kind !== 'tree') || ref !== repo.ref) return null;
  const path = rest.join('/');
  if (path !== repo.folder.replace(/\/$/, '') && !path.startsWith(repo.folder)) return null;
  if (markdownFile.test(path)) return { path, optional: false };
  // A folder, or a file without an extension: GitHub shows a folder's README.md below its files.
  const last = path.slice(path.lastIndexOf('/') + 1);
  return last.includes('.') ? null : { path: path ? `${path}/README.md` : 'README.md', optional: true };
}

/**
 * Makes every link absolute, because a chunk is read elsewhere, and passes each one to `found`.
 * Code blocks are left as they are.
 */
function rewriteLinks(markdown: string, base: string, found: (url: URL) => void): string {
  const absolute = (prefix: string, target: string) => {
    let url: URL;
    try {
      url = new URL(target, base);
    } catch {
      return prefix + target;
    }
    found(url);
    return prefix + url.href;
  };
  let fenced = false;
  return markdown
    .split('\n')
    .map((line) => {
      if (fence.test(line)) fenced = !fenced;
      if (fenced || fence.test(line)) return line;
      return line
        .replace(inlineLink, (_, prefix: string, target: string) => absolute(prefix, target))
        .replace(referenceLink, (_, prefix: string, target: string) => absolute(prefix, target))
        .replace(htmlLink, (_, prefix: string, target: string) => absolute(prefix, target));
    })
    .join('\n');
}

/** The file's sections, divided at its headings as the site pages are. */
function toPage(repo: Repo, file: File, markdown: string): Page {
  const sections: Section[] = [];
  const preamble: string[] = [];
  let lines: string[] = preamble;
  let fenced = false;
  for (const line of markdown.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?-->/g, '').split('\n')) {
    if (fence.test(line)) fenced = !fenced;
    const match = fenced ? null : headingLine.exec(line);
    if (!match) {
      lines.push(line);
      continue;
    }
    const heading = match[2]!.replace(/\s+#+\s*$/, '').trim();
    lines = [];
    sections.push({ level: match[1]!.length, heading, anchor: null, blocks: lines });
  }

  // Badges and the like before the first heading go below it; a file without headings is one section.
  const name = file.path.slice(file.path.lastIndexOf('/') + 1);
  const first = sections[0] ?? { level: 1, heading: name, anchor: null, blocks: [] };
  if (sections.length === 0) sections.push(first);
  const all = sections.map((s, i): Section => ({
    ...s,
    blocks: blocks([...(i === 0 ? preamble : []), ...s.blocks].join('\n')),
  }));

  // The anchors as read_page finds them again, from the stored Markdown.
  const rendered = all.flatMap(render).join('\n\n');
  const found = headings(rendered, 'github');
  if (found.length === all.length) all.forEach((s, i) => (s.anchor = found[i]!.anchor));

  let path = file.path.slice(repo.folder.length).replace(markdownFile, '');
  if (file.path === repo.path) path = '';
  else if (/(^|\/)readme$/i.test(path)) path = path.replace(/\/?readme$/i, '') || path;
  const title = plain((all.find((s) => s.level === 1) ?? all[0]!).heading);
  return {
    path,
    url: blobUrl(file),
    title,
    section: path.includes('/') ? path.slice(0, path.indexOf('/')) : 'home',
    markdown: rendered,
    sections: all,
  };
}
