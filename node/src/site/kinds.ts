// The kinds of source, told apart by the entry URL, and the crawler for each.

import type { Page } from './extract.ts';
import { crawlCode } from './code.ts';
import { crawlSite } from './crawl.ts';
import { crawlGitHub, parseGitHubUrl } from './github.ts';

export const sourceKinds = ['site', 'github'] as const;
export type SourceKind = (typeof sourceKinds)[number];

/**
 * A Markdown file on GitHub (https://github.com/owner/repo/blob/branch/README.md) is crawled
 * through its links to other Markdown files in the repository; any other https address is the
 * entry page of a VitePress or DocFX site. Throws with a message for the admin if the address won't do.
 */
export function detectKind(url: string): SourceKind {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('The URL is not valid.');
  }
  if (parsed.protocol !== 'https:') throw new Error('The URL must start with https://.');
  if (parsed.username || parsed.password) throw new Error('The URL must not contain a user name or password.');
  if (parsed.host === 'github.com') {
    parseGitHubUrl(parsed);
    return 'github';
  }
  return 'site';
}

/** The source's pages, and its code files if it includes its code. */
export async function crawlSource(
  source: { kind: SourceKind; url: string; includeCode: boolean },
  onProgress: (pages: number) => void,
  signal?: AbortSignal,
): Promise<Page[]> {
  if (source.kind === 'site') return crawlSite(source.url, onProgress, signal);
  const pages = await crawlGitHub(source.url, onProgress, signal);
  if (!source.includeCode) return pages;
  const files = await crawlCode(source.url, signal);
  onProgress(pages.length + files.length);
  return [...pages, ...files];
}
