import { Component, computed, inject, input } from '@angular/core';
import { RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { kindLabels } from './api';
import { Sources } from './sources';

/** One source: its name and address, and tabs for its screens. */
@Component({
  selector: 'app-source-page',
  imports: [RouterLink, RouterLinkActive, RouterOutlet],
  templateUrl: './source-page.html',
})
export class SourcePage {
  readonly id = input.required<string>();
  protected readonly sources = inject(Sources);
  protected readonly kindLabels = kindLabels;
  protected readonly source = computed(() => this.sources.find(Number(this.id())));
}
