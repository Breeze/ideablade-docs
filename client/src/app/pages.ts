import { DatePipe } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { Component, computed, input, linkedSignal, signal } from '@angular/core';
import { PageDetail, PageSummary, errorMessage } from './api';
import { apiUrl } from './auth';

@Component({
  selector: 'app-pages',
  imports: [DatePipe],
  templateUrl: './pages.html',
})
export class Pages {
  /** The source's, from the route. */
  readonly id = input.required<string>();
  protected readonly errorMessage = errorMessage;
  protected readonly filter = signal('');
  /** Nothing is selected in another source. */
  protected readonly selected = linkedSignal<string, number | null>({ source: this.id, computation: () => null });

  protected readonly pages = httpResource<PageSummary[]>(() => `${apiUrl}/sources/${this.id()}/pages`);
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
