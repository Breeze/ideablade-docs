// The kinds of source, told apart by the entry URL, and the crawler for each.

import type { Page } from './extract.ts';
import { crawlSite } from './crawl.ts';
import { crawlGitHub, parseGitHubUrl } from './github.ts';

export const sourceKinds = ['site', 'github'] as const;
export type SourceKind = (typeof sourceKinds)[number];

/**
 * A Markdown file on GitHub (https://github.com/owner/repo/blob/branch/README.md) is crawled
 * through its links to other Markdown files in the repository; any other https address is the
 * entry page of a VitePress site. Throws with a message for the admin if the address won't do.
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

export function crawlSource(
  source: { kind: SourceKind; url: string },
  onProgress: (pages: number) => void,
  signal?: AbortSignal,
): Promise<Page[]> {
  return source.kind === 'github' ? crawlGitHub(source.url, onProgress, signal) : crawlSite(source.url, onProgress, signal);
}
