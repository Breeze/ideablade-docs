import { httpResource } from '@angular/common/http';
import { Component, computed, input, linkedSignal, signal } from '@angular/core';
import { PageSummary, SearchResult, errorMessage } from './api';
import { apiUrl } from './auth';

/** Searches one source (with an id from the route) or all of them. */
@Component({
  selector: 'app-search',
  templateUrl: './search.html',
})
export class Search {
  readonly id = input<string>();
  protected readonly errorMessage = errorMessage;

  /** A source's sections are the first parts of its pages' paths. */
  private readonly pages = httpResource<PageSummary[]>(() => (this.id() ? `${apiUrl}/sources/${this.id()}/pages` : undefined));
  protected readonly sections = computed(() =>
    [...new Set((this.pages.hasValue() ? this.pages.value() : []).filter((page) => page.isCode === this.code()).map((page) => page.section))]
      .filter(Boolean)
      .sort(),
  );

  protected readonly section = linkedSignal<string | undefined, string>({ source: this.id, computation: () => '' });
  /** Code files, as search_code searches them, instead of the docs. */
  protected readonly code = signal(false);

  /** A search in another source starts afresh. */
  private readonly request = linkedSignal<string | undefined, Record<string, string> | null>({
    source: this.id,
    computation: () => null,
  });
  protected readonly results = httpResource<SearchResult>(() => {
    const params = this.request();
    return params ? { url: `${apiUrl}/search`, params } : undefined;
  });

  protected search(q: string) {
    if (!q.trim()) return;
    const id = this.id();
    const section = this.section();
    this.request.set({ q, ...(id ? { source: id } : {}), ...(section ? { section } : {}), ...(this.code() ? { code: 'true' } : {}) });
  }
}
