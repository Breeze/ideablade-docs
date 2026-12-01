import { httpResource } from '@angular/common/http';
import { Component, signal } from '@angular/core';
import { SearchResult, errorMessage } from './api';
import { apiUrl } from './auth';

@Component({
  selector: 'app-search',
  template: `
    <h1>Search</h1>
    <p class="hint">What an assistant gets from the search_docs tool.</p>
    <form class="actions" (submit)="$event.preventDefault(); search(query.value, section.value)">
      <input #query type="search" aria-label="Question" placeholder="How do I save changes?" required />
      <select #section aria-label="Section">
        <option value="">All sections</option>
        @for (name of sections; track name) {
          <option [value]="name">{{ name }}</option>
        }
      </select>
      <button type="submit" class="primary" [disabled]="results.isLoading()">Search</button>
    </form>

    @if (results.error(); as error) {
      <p class="error" role="alert">{{ errorMessage(error) }}</p>
    } @else if (results.isLoading()) {
      <p role="status">Searching…</p>
    } @else if (results.hasValue() && results.value(); as result) {
      @if (result.warning) {
        <p class="warning">{{ result.warning }}</p>
      }
      @for (hit of result.hits; track $index) {
        <article>
          <h2><a [href]="hit.url" target="_blank" rel="noreferrer">{{ hit.headingPath }}</a></h2>
          <p class="hint">
            {{ hit.path || 'home' }} · meaning: {{ hit.vectorRank ? '#' + hit.vectorRank : 'no match' }}
            · keywords: {{ hit.keywordRank ? '#' + hit.keywordRank : 'no match' }}
          </p>
          <pre>{{ hit.content }}</pre>
        </article>
      } @empty {
        <p>Nothing found.</p>
      }
    }
  `,
})
export class Search {
  protected readonly errorMessage = errorMessage;
  protected readonly sections = ['guide', 'query', 'metadata', 'server', 'api'];

  private readonly request = signal<Record<string, string> | null>(null);
  protected readonly results = httpResource<SearchResult>(() => {
    const params = this.request();
    return params ? { url: `${apiUrl}/search`, params } : undefined;
  });

  protected search(q: string, section: string) {
    if (q.trim()) this.request.set(section ? { q, section } : { q });
  }
}
