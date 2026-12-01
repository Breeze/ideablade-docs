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
  template: `
    <h1>Ingestion</h1>
    @if (error(); as message) {
      <p class="error" role="alert">{{ message }}</p>
    }

    @if (statusValue(); as status) {
      <dl class="facts">
        <div><dt>Pages</dt><dd>{{ status.pages | number }}</dd></div>
        <div><dt>Chunks</dt><dd>{{ status.chunks | number }}</dd></div>
        <div>
          <dt>Content last changed</dt>
          <dd>{{ status.updatedAt ? (status.updatedAt | date: 'medium') : 'Never' }}</dd>
        </div>
        <div><dt>Source</dt><dd><a [href]="status.sourceUrl" target="_blank" rel="noreferrer">{{ status.sourceUrl }}</a></dd></div>
        <div><dt>Embedding model</dt><dd>{{ status.embeddingModel }}</dd></div>
        <div><dt>MCP server</dt><dd><code>{{ status.mcpUrl }}</code></dd></div>
      </dl>
      @if (status.outdatedChunks > 0) {
        <p class="warning">
          {{ status.outdatedChunks | number }} chunks were embedded with another model, and are only
          found by keyword. Run an update to embed them again.
        </p>
      }
    }

    <section>
      <div class="actions">
        <button type="button" [disabled]="busy()" (click)="start('Check')">Check for changes</button>
        <button type="button" class="primary" [disabled]="busy()" (click)="start('Update')">Update</button>
        <button type="button" [disabled]="busy()" (click)="start('Rebuild')">Rebuild</button>
      </div>
      <p class="hint">
        A check only compares. An update stores what changed. A rebuild embeds every page again.
      </p>
      @if (active(); as run) {
        <p class="running" role="status">
          {{ run.kind }}: {{ run.stage ?? 'Waiting to start' }}
          ({{ run.pagesCrawled }} pages read)
          <button type="button" [disabled]="run.status !== 'Running'" (click)="cancel(run)">Cancel</button>
        </p>
      }
    </section>

    <section>
      <h2>Schedule</h2>
      @if (settingsValue(); as settings) {
        <label>
          Update automatically
          <select #hours (change)="saveSchedule(hours.value)">
            @for (option of schedules; track option.hours) {
              <option [value]="option.hours" [selected]="option.hours === (settings.updateEveryHours ?? 0)">
                {{ option.label }}
              </option>
            }
            @if (isCustom(settings)) {
              <option [value]="settings.updateEveryHours" selected>Every {{ settings.updateEveryHours }} hours</option>
            }
          </select>
        </label>
      }
    </section>

    <section>
      <h2>History</h2>
      <table>
        <thead>
          <tr><th>Started</th><th>Run</th><th>By</th><th>Result</th><th>Changes</th><th>Embedded</th><th>Reused</th></tr>
        </thead>
        <tbody>
          @for (run of runList(); track run.id) {
            <tr>
              <td>{{ run.createdAt | date: 'medium' }}</td>
              <td>{{ run.kind }}</td>
              <td>{{ run.startedBy }}</td>
              <td>
                <span [class]="'status ' + run.status.toLowerCase()">{{ run.status }}</span>
                @if (run.error) {
                  <div class="error">{{ run.error }}</div>
                }
                @if (wasRefused(run) && run.id === runList()[0].id) {
                  <button type="button" [disabled]="busy()" (click)="allowRemoval(run)">Remove the pages</button>
                }
              </td>
              <td>
                @if (run.changes.length > 0) {
                  <details>
                    <summary>{{ run.pagesAdded }} new, {{ run.pagesChanged }} changed, {{ run.pagesRemoved }} gone</summary>
                    <ul>
                      @for (change of run.changes; track change.path) {
                        <li>{{ change.title }} ({{ change.change }})</li>
                      }
                    </ul>
                  </details>
                } @else if (run.status === 'Succeeded') {
                  None
                }
              </td>
              <td>{{ run.chunksEmbedded | number }}</td>
              <td>{{ run.chunksReused | number }}</td>
            </tr>
          } @empty {
            <tr><td colspan="7">Nothing has run yet. Start with an update.</td></tr>
          }
        </tbody>
      </table>
    </section>
  `,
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
