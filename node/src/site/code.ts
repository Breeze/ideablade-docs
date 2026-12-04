// Reads the source code of a GitHub repository, for a GitHub source that includes its code: every
// code file in the entry file's folder or below, from one download of the repository's archive.
// Each file is a page whose path is the file's path (with its extension, which no Markdown page
// has) and whose text is the file as it is.

import { gunzipSync } from 'node:zlib';
import { config } from '../config.ts';
import type { Page } from './extract.ts';
import { parseGitHubUrl } from './github.ts';

/** The languages of the files that are read, by extension. The language names the code fence. */
const languages: Record<string, string> = {
  ts: 'ts', tsx: 'tsx', mts: 'ts', cts: 'ts', js: 'js', jsx: 'jsx', mjs: 'js', cjs: 'js',
  cs: 'csharp', csproj: 'xml', props: 'xml', targets: 'xml', razor: 'razor', cshtml: 'razor',
  html: 'html', css: 'css', scss: 'scss', json: 'json', sql: 'sql', ps1: 'powershell', sh: 'sh',
};
/** Generated, vendored or built: nothing anyone writes or reads to learn the code. */
const skippedFolders = new Set(['node_modules', 'dist', 'bin', 'obj', 'coverage', '.angular', '.vs', '.git', 'Migrations', 'wwwroot']);
const skippedFiles = [/^package-lock\.json$/, /\.min\.(js|css)$/, /\.d\.ts$/, /\.Designer\.cs$/, /ModelSnapshot\.cs$/];
/** Larger files are usually data or generated, and would crowd out everything else in a search. */
const maxFileSize = 200_000;
const maxArchiveSize = 200_000_000;

export const languageOf = (path: string) => languages[path.slice(path.lastIndexOf('.') + 1).toLowerCase()] ?? '';

export async function crawlCode(entryUrl: string, signal?: AbortSignal): Promise<Page[]> {
  const entry = parseGitHubUrl(new URL(entryUrl));
  const folder = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/') + 1) : '';
  const archive = await download(
    `https://codeload.github.com/${entry.owner}/${entry.repo}/tar.gz/${encodeURIComponent(entry.ref)}`,
    signal,
  );

  const pages: Page[] = [];
  for (const file of readTar(gunzipSync(archive))) {
    // Every path in GitHub's archive starts with a folder named after the repository and commit.
    const path = file.path.slice(file.path.indexOf('/') + 1);
    if (!path.startsWith(folder) || !isCode(path) || file.data.length > maxFileSize) continue;
    const text = file.data.toString('utf8');
    if (text.includes('\0')) continue;
    const relative = path.slice(folder.length);
    pages.push({
      path: relative,
      url: `https://github.com/${entry.owner}/${entry.repo}/blob/${entry.ref}/${path.split('/').map(encodeURIComponent).join('/')}`,
      title: relative.slice(relative.lastIndexOf('/') + 1),
      section: relative.includes('/') ? relative.slice(0, relative.indexOf('/')) : '',
      markdown: text.replace(/\r\n?/g, '\n'),
      sections: [],
      isCode: true,
    });
    if (pages.length > config.maxCodeFiles)
      throw new Error(`The repository has more than ${config.maxCodeFiles} code files.`);
  }
  return pages.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function isCode(path: string): boolean {
  const parts = path.split('/');
  const name = parts.pop()!;
  return !!languageOf(name) && !parts.some((p) => skippedFolders.has(p)) && !skippedFiles.some((r) => r.test(name));
}

async function download(url: string, signal?: AbortSignal): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(120_000);
      const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      if (response.status === 404) throw new Error('The repository or branch was not found. Is the repository public?');
      if (response.status >= 500 && attempt < 3) continue;
      if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
      if (Number(response.headers.get('content-length') ?? 0) > maxArchiveSize) throw new Error('The archive is too large.');
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length > maxArchiveSize) throw new Error('The archive is too large.');
      return data;
    } catch (error) {
      signal?.throwIfAborted();
      const message = (error as Error).message;
      if (attempt >= 3 || message.includes('not found') || message.includes('too large'))
        throw new Error(`Could not read the code at ${url}: ${message}`, { cause: error });
    }
  }
}

/**
 * The regular files in a tar archive (POSIX ustar, with pax headers for long paths, as GitHub
 * makes them).
 */
export function* readTar(tar: Buffer): Generator<{ path: string; data: Buffer }> {
  let longPath: string | undefined;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start: number, length: number) => {
      const bytes = header.subarray(start, start + length);
      const end = bytes.indexOf(0);
      return bytes.subarray(0, end < 0 ? length : end).toString('utf8');
    };
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1) || '0';
    const data = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;

    if (type === 'x') {
      // "<length> path=<value>\n" records; only the path matters here.
      longPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'))?.[1];
      continue;
    }
    if (type === 'L') {
      longPath = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    const prefix = field(345, 155);
    const path = longPath ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longPath = undefined;
    if (type === '0' || type === '7') yield { path, data };
  }
}
