import { DatePipe } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { Component, computed, signal } from '@angular/core';
import { PageDetail, PageSummary, errorMessage } from './api';
import { apiUrl } from './auth';

@Component({
  selector: 'app-pages',
  imports: [DatePipe],
  template: `
    <h1>Pages</h1>
    @if (pages.error() ?? detail.error(); as error) {
      <p class="error" role="alert">{{ errorMessage(error) }}</p>
    }
    <label>
      Filter
      <input #text type="search" (input)="filter.set(text.value)" placeholder="Title or path" />
    </label>

    <div class="columns">
      <table>
        <thead>
          <tr><th>Page</th><th>Chunks</th><th>Stored</th></tr>
        </thead>
        <tbody>
          @for (page of filtered(); track page.id) {
            <tr [class.selected]="page.id === selected()">
              <td>
                <button type="button" class="link" (click)="selected.set(page.id)">{{ page.title }}</button>
                <div class="hint">{{ page.path || 'home' }}</div>
              </td>
              <td>{{ page.chunks }}</td>
              <td>{{ page.updatedAt | date: 'short' }}</td>
            </tr>
          } @empty {
            <tr><td colspan="3">{{ pages.isLoading() ? 'Loading…' : 'No pages.' }}</td></tr>
          }
        </tbody>
      </table>

      @if (detail.hasValue() && detail.value(); as page) {
        <section>
          <h2><a [href]="page.url" target="_blank" rel="noreferrer">{{ page.title }}</a></h2>
          @for (chunk of page.chunks; track chunk.ordinal) {
            <article>
              <h3>{{ chunk.headingPath }}</h3>
              <pre>{{ chunk.content }}</pre>
            </article>
          }
        </section>
      }
    </div>
  `,
})
export class Pages {
  protected readonly errorMessage = errorMessage;
  protected readonly filter = signal('');
  protected readonly selected = signal<number | null>(null);

  protected readonly pages = httpResource<PageSummary[]>(() => `${apiUrl}/pages`);
  protected readonly detail = httpResource<PageDetail>(() =>
    this.selected() === null ? undefined : `${apiUrl}/pages/${this.selected()}`,
  );

  protected readonly filtered = computed(() => {
    const text = this.filter().trim().toLowerCase();
    return (this.pages.hasValue() ? this.pages.value() : []).filter((page) =>
      `${page.title} ${page.path}`.toLowerCase().includes(text),
    );
  });
}
