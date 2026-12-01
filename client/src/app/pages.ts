import { DatePipe } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { Component, computed, signal } from '@angular/core';
import { PageDetail, PageSummary, errorMessage } from './api';
import { apiUrl } from './auth';

@Component({
  selector: 'app-pages',
  imports: [DatePipe],
  templateUrl: './pages.html',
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
