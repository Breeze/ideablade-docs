import { Component, computed, inject, input, signal } from '@angular/core';
import { Router } from '@angular/router';
import { Api, errorMessage, kindLabels, sourceInput } from './api';
import { Sources } from './sources';

/** Adds a source, or (with an id) changes or deletes one. */
@Component({
  selector: 'app-source-form',
  templateUrl: './source-form.html',
})
export class SourceForm {
  /** From the route: none when adding. */
  readonly id = input<string>();
  private readonly api = inject(Api);
  private readonly router = inject(Router);
  private readonly sources = inject(Sources);
  protected readonly kindLabels = kindLabels;

  protected readonly source = computed(() => {
    const id = this.id();
    return id === undefined ? undefined : this.sources.find(Number(id));
  });
  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly done = signal<string | null>(null);

  protected async save(name: string, url: string, description: string, includeCode: boolean) {
    const existing = this.source();
    const fields = { name, url, description: description.trim() || null, includeCode };
    const saved = await this.act(async () =>
      existing
        ? this.api.updateSource(existing.id, { ...sourceInput(existing), ...fields })
        : this.api.createSource({ ...fields, updateEveryHours: null }),
    );
    if (!saved) return;
    if (existing) this.done.set('Saved. A new URL, or the change to the code, takes effect at the next run.');
    else await this.router.navigate(['/sources', saved.id, 'ingestion']);
  }

  protected async remove() {
    const source = this.source();
    if (!source) return;
    const files = source.files ? ` and ${source.files} code files` : '';
    const question = `Delete ${source.name} with its ${source.pages} pages${files} and its run history? This can't be undone.`;
    if (!confirm(question)) return;
    if ((await this.act(() => this.api.deleteSource(source.id))) !== undefined) await this.router.navigate(['/']);
  }

  /** The action's result, or undefined if it failed. */
  private async act<T>(action: () => Promise<T>): Promise<T | undefined> {
    this.error.set(null);
    this.done.set(null);
    this.saving.set(true);
    try {
      return await action();
    } catch (error) {
      this.error.set(errorMessage(error));
      return undefined;
    } finally {
      this.saving.set(false);
      this.sources.reload();
    }
  }
}
