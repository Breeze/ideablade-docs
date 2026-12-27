// Reads a published VitePress site by following its links from the entry page, including a DocFX API
// reference published in one of its folders. Such a site may
// have no sitemap, and its API reference may be generated at build time, so it isn't in the Git
// repository either.

import { config } from '../config.ts';
import { extract, parse, type Page } from './extract.ts';

/**
 * The pages under the entry page's folder: for https://example.com/docs/intro, everything under
 * https://example.com/docs/. Paths are relative to that folder. A crawl that `signal` cancels
 * stops with its reason, at the next page.
 */
export async function crawlSite(
  entryUrl: string,
  onProgress: (pages: number) => void = () => {},
  signal?: AbortSignal,
): Promise<Page[]> {
  const base = new URL('./', entryUrl);
  const entry = normalize(new URL(entryUrl), base);
  if (!entry) throw new Error(`${entryUrl} is not a page address.`);
  const site = { base, entry };
  const seen = new Set([entry.href]);
  const pages = new Map<string, Page>();
  let level = [entry];

  // Breadth first, one level of links at a time.
  while (level.length > 0) {
    signal?.throwIfAborted();
    const fetched = await mapLimit(level, config.crawlConcurrency, (url) => fetchPage(url, site, signal));
    for (const { page } of fetched) if (page) pages.set(page.path, page);
    onProgress(pages.size);

    level = fetched.flatMap((f) => f.links).filter((link) => !seen.has(link.href) && seen.add(link.href));
    if (seen.size > config.maxPages) throw new Error(`The site has more than ${config.maxPages} pages.`);
  }

  if (!pages.has(entry.pathname.slice(base.pathname.length)))
    throw new Error(`${entry.href} has no documentation content. Is it a VitePress or DocFX site?`);
  return [...pages.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

type Site = { base: URL; entry: URL };

async function fetchPage(url: URL, site: Site, signal?: AbortSignal): Promise<{ page: Page | null; links: URL[] }> {
  const response = await download(url, site, signal);
  if (!response) return { page: null, links: [] };
  const { pageUrl, html } = response;

  const document = parse(html);
  const links = new Map<string, URL>();
  for (const a of document.querySelectorAll('a[href]')) {
    let link: URL;
    try {
      link = new URL(a.getAttribute('href')!, pageUrl);
    } catch {
      continue;
    }
    const normalized = normalize(link, site.base);
    if (normalized) links.set(normalized.href, normalized);
  }
  const path = pageUrl.pathname.slice(site.base.pathname.length);
  return { page: extract(document, pageUrl, path), links: [...links.values()] };
}

/** Null if there is no page at the address. Network errors and server errors are retried twice. */
async function download(url: URL, site: Site, signal?: AbortSignal): Promise<{ pageUrl: URL; html: string } | null> {
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(30_000);
      const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (response.status === 404 && url.href !== site.entry.href) {
        console.warn(`Dead link on the site: ${url.href}`);
        return null;
      }
      if (response.status >= 500 && attempt < 3) continue;
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);

      // After a redirect, the page belongs to the address it was served from.
      const pageUrl = normalize(new URL(response.url), site.base);
      return pageUrl && response.headers.get('content-type')?.startsWith('text/html')
        ? { pageUrl, html: await response.text() }
        : null;
    } catch (error) {
      signal?.throwIfAborted();
      if (attempt >= 3) throw new Error(`Could not read ${url.href}: ${(error as Error).message}`, { cause: error });
    }
  }
}

/** One address per page, or null for a link that isn't to a page of this site. */
export function normalize(link: URL, base: URL): URL | null {
  if (link.protocol !== base.protocol || link.host !== base.host) return null;

  let path = link.pathname;
  // DocFX names a page after its type, such as IdeaBlade.Validation.ValidationError.html. Without
  // the .html, nothing would tell it from a file that isn't a page.
  if (/[^/]*\.[^/]*\.html$/.test(path)) return path.startsWith(base.pathname) ? new URL(path, base) : null;
  if (path.endsWith('.html')) path = path.slice(0, -'.html'.length);
  if (path.endsWith('/index')) path = path.slice(0, -'index'.length);
  if (path + '/' === base.pathname) path = base.pathname;

  const last = path.slice(path.lastIndexOf('/') + 1);
  return path.startsWith(base.pathname) && !last.includes('.') ? new URL(path, base) : null;
}

/** Runs fn over the items, at most `limit` at a time, and keeps their order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}
