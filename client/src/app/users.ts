import { httpResource } from '@angular/common/http';
import { Component, computed, inject, signal } from '@angular/core';
import { Api, UserAccount, errorMessage } from './api';
import { apiUrl } from './auth';

@Component({
  selector: 'app-users',
  template: `
    <h1>Users</h1>
    <p class="hint">Every user can use the MCP server. Administrators can also use this site.</p>
    @if (error(); as message) {
      <p class="error" role="alert">{{ message }}</p>
    }
    @if (done(); as message) {
      <p role="status">{{ message }}</p>
    }

    <table>
      <thead>
        <tr><th>Email</th><th>Role</th><th></th></tr>
      </thead>
      <tbody>
        @for (user of list(); track user.id) {
          <tr>
            <td>{{ user.email }}</td>
            <td>{{ user.isAdmin ? 'Administrator' : 'User' }}</td>
            <td class="actions">
              <button type="button" (click)="passwordFor.set(user)">Set password</button>
              <button type="button" (click)="remove(user)">Delete</button>
            </td>
          </tr>
        }
      </tbody>
    </table>

    @if (passwordFor(); as user) {
      <section>
        <h2>New password for {{ user.email }}</h2>
        <form (submit)="$event.preventDefault(); setPassword(user, newPassword.value)">
          <label>
            Password (at least 12 characters)
            <input #newPassword type="password" autocomplete="new-password" minlength="12" required />
          </label>
          <p class="hint">This signs the user out everywhere.</p>
          <div class="actions">
            <button type="submit" class="primary">Save</button>
            <button type="button" (click)="passwordFor.set(null)">Cancel</button>
          </div>
        </form>
      </section>
    }

    <section>
      <h2>Add a user</h2>
      <form #form (submit)="$event.preventDefault(); add(form, email.value, password.value, admin.checked)">
        <label>Email <input #email type="email" autocomplete="off" required /></label>
        <label>
          Password (at least 12 characters)
          <input #password type="password" autocomplete="new-password" minlength="12" required />
        </label>
        <label class="inline"><input #admin type="checkbox" /> Administrator</label>
        <div class="actions"><button type="submit" class="primary">Add</button></div>
      </form>
    </section>
  `,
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
