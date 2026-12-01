import { httpResource } from '@angular/common/http';
import { Component, signal } from '@angular/core';
import { SearchResult, errorMessage } from './api';
import { apiUrl } from './auth';

@Component({
  selector: 'app-search',
  templateUrl: './search.html',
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
