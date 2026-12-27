import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { apiUrl } from './auth';

export interface Me {
  name: string;
  isAdmin: boolean;
}

/** The whole store, and where assistants connect. */
export interface Status {
  pages: number;
  chunks: number;
  outdatedChunks: number;
  embeddingModel: string;
  mcpUrl: string;
}

export type SourceKind = 'site' | 'github';

/** What an admin enters for a source. */
export interface SourceInput {
  name: string;
  /** Where the crawl starts. The server works out the kind from it. */
  url: string;
  /** What assistants are told about the source. */
  description: string | null;
  /** Hours between automatic updates; null for none. */
  updateEveryHours: number | null;
  /** A GitHub source's repository code is read too. */
  includeCode: boolean;
}

export interface Source extends SourceInput {
  id: number;
  kind: SourceKind;
  pages: number;
  /** Code files. */
  files: number;
  chunks: number;
  outdatedChunks: number;
  updatedAt: string | null;
  activeRun: { id: number; kind: RunKind; status: 'Queued' | 'Running'; stage: string | null } | null;
  lastRun: { id: number; kind: RunKind; status: RunStatus; finishedAt: string | null } | null;
}

export type RunKind = 'Check' | 'Update' | 'Rebuild';
export type RunStatus = 'Queued' | 'Running' | 'Succeeded' | 'Failed' | 'Canceled';

export interface Run {
  id: number;
  sourceId: number;
  kind: RunKind;
  status: RunStatus;
  startedBy: string;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  stage: string | null;
  pagesCrawled: number;
  pagesAdded: number;
  pagesChanged: number;
  pagesRemoved: number;
  chunksEmbedded: number;
  chunksReused: number;
  changes: { path: string; title: string; change: string }[];
  /** The run stopped because it would have removed too many pages. */
  requiresRemovalApproval: boolean;
  error: string | null;
}

export interface PageSummary {
  id: number;
  path: string;
  url: string;
  title: string;
  section: string;
  isCode: boolean;
  updatedAt: string;
  chunks: number;
}

export interface PageDetail {
  title: string;
  url: string;
  chunks: { ordinal: number; headingPath: string; content: string }[];
}

export interface SearchResult {
  hits: {
    source: string;
    title: string;
    headingPath: string;
    path: string;
    url: string;
    content: string;
    vectorRank: number | null;
    keywordRank: number | null;
  }[];
  warning: string | null;
}

export interface UserAccount {
  id: string;
  email: string;
  isAdmin: boolean;
}

/** Everything that changes something. Screens read with httpResource. */
@Injectable({ providedIn: 'root' })
export class Api {
  private readonly http = inject(HttpClient);

  createSource(source: SourceInput) {
    return firstValueFrom(this.http.post<Source>(`${apiUrl}/sources`, source));
  }

  updateSource(id: number, source: SourceInput) {
    return firstValueFrom(this.http.put<Source>(`${apiUrl}/sources/${id}`, source));
  }

  deleteSource(id: number) {
    return firstValueFrom(this.http.delete(`${apiUrl}/sources/${id}`), { defaultValue: null });
  }

  startRun(sourceId: number, kind: RunKind, allowLargeRemoval = false) {
    return this.post(`/sources/${sourceId}/runs`, { kind, allowLargeRemoval });
  }

  cancelRun(id: number) {
    return this.post(`/runs/${id}/cancel`, {});
  }

  createUser(email: string, password: string, isAdmin: boolean) {
    return this.post('/users', { email, password, isAdmin });
  }

  setPassword(id: string, password: string) {
    return firstValueFrom(
      this.http.put(`${apiUrl}/users/${encodeURIComponent(id)}/password`, { password }),
      { defaultValue: null },
    );
  }

  deleteUser(id: string) {
    return firstValueFrom(this.http.delete(`${apiUrl}/users/${encodeURIComponent(id)}`), {
      defaultValue: null,
    });
  }

  private post(path: string, body: object) {
    return firstValueFrom(this.http.post(`${apiUrl}${path}`, body), { defaultValue: null });
  }
}

/** The server's explanation if it sent one. */
export function errorMessage(error: unknown): string {
  // httpResource can wrap the response's error.
  const cause = error instanceof Error && error.cause ? error.cause : error;
  if (cause instanceof HttpErrorResponse) {
    if (cause.status === 0) return 'The server cannot be reached.';
    const detail: unknown = cause.error?.detail;
    return typeof detail === 'string' ? detail : `The server answered ${cause.status}.`;
  }
  return 'Something went wrong. See the browser console.';
}

/** What a source's kind means, for people. */
export const kindLabels: Record<SourceKind, string> = {
  site: 'Documentation site',
  github: 'Markdown on GitHub',
};

/** The fields an admin edits, from a source. */
export const sourceInput = ({ name, url, description, updateEveryHours, includeCode }: SourceInput): SourceInput => ({
  name,
  url,
  description,
  updateEveryHours,
  includeCode,
});
