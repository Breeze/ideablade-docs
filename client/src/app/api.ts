import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { apiUrl } from './auth';

export interface Me {
  name: string;
  isAdmin: boolean;
}

export interface Status {
  pages: number;
  chunks: number;
  outdatedChunks: number;
  updatedAt: string | null;
  embeddingModel: string;
  sourceUrl: string;
  mcpUrl: string;
}

export type RunKind = 'Check' | 'Update' | 'Rebuild';
export type RunStatus = 'Queued' | 'Running' | 'Succeeded' | 'Failed' | 'Canceled';

export interface Run {
  id: number;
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

export interface Settings {
  updateEveryHours: number | null;
}

export interface PageSummary {
  id: number;
  path: string;
  url: string;
  title: string;
  section: string;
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

  startRun(kind: RunKind, allowLargeRemoval = false) {
    return this.post('/runs', { kind, allowLargeRemoval });
  }

  cancelRun(id: number) {
    return this.post(`/runs/${id}/cancel`, {});
  }

  saveSettings(settings: Settings) {
    return firstValueFrom(this.http.put(`${apiUrl}/settings`, settings), { defaultValue: null });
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
