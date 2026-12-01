import { DatePipe, DecimalPipe } from '@angular/common';
import { httpResource } from '@angular/common/http';
import { Component, computed, effect, inject, signal } from '@angular/core';
import { Api, Run, RunKind, Settings, Status, errorMessage } from './api';
import { apiUrl } from './auth';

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
  private readonly api = inject(Api);

  protected readonly schedules = [
    { hours: 0, label: 'Never' },
    { hours: 1, label: 'Every hour' },
    { hours: 6, label: 'Every 6 hours' },
    { hours: 24, label: 'Every day' },
    { hours: 168, label: 'Every week' },
  ];

  private readonly status = httpResource<Status>(() => `${apiUrl}/status`);
  private readonly settings = httpResource<Settings>(() => `${apiUrl}/settings`);
  private readonly runs = httpResource<Run[]>(() => `${apiUrl}/runs`);

  protected readonly statusValue = computed(() => (this.status.hasValue() ? this.status.value() : undefined));
  protected readonly settingsValue = computed(() => (this.settings.hasValue() ? this.settings.value() : undefined));
  protected readonly runList = computed<Run[]>(() => (this.runs.hasValue() ? this.runs.value() : []));
  protected readonly active = computed(() =>
    this.runList().find((run) => run.status === 'Queued' || run.status === 'Running'),
  );

  private readonly starting = signal(false);
  protected readonly busy = computed(() => this.starting() || this.active() !== undefined);

  private readonly actionError = signal<string | null>(null);
  protected readonly error = computed(() => {
    const failed = this.status.error() ?? this.runs.error() ?? this.settings.error();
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
      }
      wasActive = isActive;
    });
  }

  protected async start(kind: RunKind, allowLargeRemoval = false) {
    const question = confirmations[kind];
    if (question && !confirm(question)) return;

    this.starting.set(true);
    await this.act(() => this.api.startRun(kind, allowLargeRemoval));
    this.starting.set(false);
  }

  protected async allowRemoval(run: Run) {
    const question = `Remove ${run.pagesRemoved} pages from the store? Check the site first: it may only be incomplete.`;
    if (confirm(question)) await this.start('Update', true);
  }

  protected cancel(run: Run) {
    return this.act(() => this.api.cancelRun(run.id));
  }

  protected async saveSchedule(value: string) {
    await this.act(() => this.api.saveSettings({ updateEveryHours: Number(value) || null }));
    this.settings.reload();
  }

  protected isCustom(settings: Settings) {
    return !this.schedules.some((option) => option.hours === (settings.updateEveryHours ?? 0));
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
