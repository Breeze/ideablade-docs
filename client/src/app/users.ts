import { httpResource } from '@angular/common/http';
import { Component, computed, inject, signal } from '@angular/core';
import { Api, UserAccount, errorMessage } from './api';
import { apiUrl } from './auth';

@Component({
  selector: 'app-users',
  templateUrl: './users.html',
})
export class Users {
  private readonly api = inject(Api);

  private readonly users = httpResource<UserAccount[]>(() => `${apiUrl}/users`);
  protected readonly list = computed(() => (this.users.hasValue() ? this.users.value() : []));
  protected readonly passwordFor = signal<UserAccount | null>(null);
  protected readonly done = signal<string | null>(null);

  private readonly actionError = signal<string | null>(null);
  protected readonly error = computed(() => {
    const failed = this.users.error();
    return this.actionError() ?? (failed ? errorMessage(failed) : null);
  });

  protected async add(form: HTMLFormElement, email: string, password: string, isAdmin: boolean) {
    if (await this.act(() => this.api.createUser(email, password, isAdmin), `Added ${email}.`)) form.reset();
  }

  protected async setPassword(user: UserAccount, password: string) {
    const saved = await this.act(
      () => this.api.setPassword(user.id, password),
      `Changed the password of ${user.email}.`,
    );
    if (saved) this.passwordFor.set(null);
  }

  protected async remove(user: UserAccount) {
    if (!confirm(`Delete ${user.email}? This can't be undone.`)) return;
    await this.act(() => this.api.deleteUser(user.id), `Deleted ${user.email}.`);
  }

  private async act(action: () => Promise<unknown>, success: string): Promise<boolean> {
    this.actionError.set(null);
    this.done.set(null);
    try {
      await action();
      this.done.set(success);
      return true;
    } catch (error) {
      this.actionError.set(errorMessage(error));
      return false;
    } finally {
      this.users.reload();
    }
  }
}
