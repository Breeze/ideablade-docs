import { httpResource } from '@angular/common/http';
import { Injectable, computed, effect } from '@angular/core';
import { Source } from './api';
import { apiUrl } from './auth';

const pollMilliseconds = 3000;

/**
 * The sources with their facts, shared by the navigation and the source screens. While a run is
 * queued or running anywhere, it reloads now and then, so the navigation shows how runs go.
 */
@Injectable({ providedIn: 'root' })
export class Sources {
  private readonly resource = httpResource<Source[]>(() => `${apiUrl}/sources`);

  readonly list = computed<Source[]>(() => (this.resource.hasValue() ? this.resource.value() : []));
  readonly isLoaded = computed(() => this.resource.hasValue());
  readonly error = computed(() => this.resource.error());
  private readonly anyActive = computed(() => this.list().some((source) => source.activeRun !== null));

  constructor() {
    effect((onCleanup) => {
      if (!this.anyActive()) return;
      const timer = setInterval(() => this.reload(), pollMilliseconds);
      onCleanup(() => clearInterval(timer));
    });
  }

  find(id: number): Source | undefined {
    return this.list().find((source) => source.id === id);
  }

  reload() {
    this.resource.reload();
  }
}
