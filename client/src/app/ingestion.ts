import { DatePipe, DecimalPipe } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { Component, computed, effect, inject, input, signal } from '@angular/core';
import { Api, Run, RunKind, Source, Status, errorMessage, sourceInput } from './api';
import { apiUrl } from './auth';
import { Sources } from './sources';

const pollMilliseconds = 2000;

const confirmations: Partial<Record<RunKind, string>> = {
  Rebuild: 'Embed every page again? This takes several minutes. An update is enough for new content.',
};

@Component({
  selector: 'app-ingestion',
  imports: [DatePipe, DecimalPipe],
  templateUrl: './ingestion.html',
})
export class Ingestion {
  /** The source's, from the route. */
  readonly id = input.required<string>();
  private readonly api = inject(Api);
  private readonly sources = inject(Sources);

  protected readonly schedules = [
    { hours: 0, label: 'Never' },
    { hours: 1, label: 'Every hour' },
    { hours: 6, label: 'Every 6 hours' },
    { hours: 24, label: 'Every day' },
    { hours: 168, label: 'Every week' },
  ];

  private readonly status = httpResource<Status>(() => `${apiUrl}/status`);
  private readonly runs = httpResource<Run[]>(() => `${apiUrl}/sources/${this.id()}/runs`);

  protected readonly statusValue = computed(() => (this.status.hasValue() ? this.status.value() : undefined));
  protected readonly source = computed(() => this.sources.find(Number(this.id())));
  /** Only the runs of this source: after switching sources, the previous one's stay until the new ones come. */
  protected readonly runList = computed<Run[]>(() =>
    this.runs.hasValue() ? this.runs.value().filter((run) => run.sourceId === Number(this.id())) : [],
  );
  protected readonly active = computed(() =>
    this.runList().find((run) => run.status === 'Queued' || run.status === 'Running'),
  );

  private readonly starting = signal(false);
  protected readonly busy = computed(() => this.starting() || this.active() !== undefined);

  private readonly actionError = signal<string | null>(null);
  protected readonly error = computed(() => {
    const failed = this.status.error() ?? this.runs.error();
    return this.actionError() ?? (failed ? errorMessage(failed) : null);
  });

  private readonly isActive = computed(() => this.active() !== undefined);

  constructor() {
    // Follows a run while there is one, and then shows what it changed.
    let wasActive = false;
    effect((onCleanup) => {
      const isActive = this.isActive();
      if (isActive) {
        const timer = setInterval(() => this.runs.reload(), pollMilliseconds);
        onCleanup(() => clearInterval(timer));
      } else if (wasActive) {
        this.status.reload();
        this.sources.reload();
      }
      wasActive = isActive;
    });
  }

  protected async start(kind: RunKind, allowLargeRemoval = false) {
    const question = confirmations[kind];
    if (question && !confirm(question)) return;

    this.starting.set(true);
    await this.act(() => this.api.startRun(Number(this.id()), kind, allowLargeRemoval));
    this.starting.set(false);
    this.sources.reload();
  }

  protected async allowRemoval(run: Run) {
    const question = `Remove ${run.pagesRemoved} pages from the store? Check the source first: it may only be incomplete.`;
    if (confirm(question)) await this.start('Update', true);
  }

  protected async cancel(run: Run) {
    await this.act(() => this.api.cancelRun(run.id));
    this.sources.reload();
  }

  protected async saveSchedule(source: Source, value: string) {
    await this.act(() => this.api.updateSource(source.id, { ...sourceInput(source), updateEveryHours: Number(value) || null }));
    this.sources.reload();
  }

  protected isCustom(source: Source) {
    return !this.schedules.some((option) => option.hours === (source.updateEveryHours ?? 0));
  }

  /** Only a refused run can be allowed; other failures need fixing. */
  protected wasRefused(run: Run) {
    return run.status === 'Failed' && run.requiresRemovalApproval;
  }

  private async act(action: () => Promise<unknown>) {
    this.actionError.set(null);
    try {
      await action();
    } catch (error) {
      this.actionError.set(errorMessage(error));
    }
    this.runs.reload();
  }
}
