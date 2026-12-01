import { httpResource } from '@angular/common/http';
import { Component, computed, inject, signal } from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { Me, errorMessage } from './api';
import { Auth, apiUrl } from './auth';

@Component({
  selector: 'app-root',
  imports: [RouterLink, RouterLinkActive, RouterOutlet],
  template: `
    @if (signInError(); as message) {
      <main>
        <p class="error" role="alert">{{ message }}</p>
        <a href="/">Try again</a>
      </main>
    } @else if (me.error()) {
      <main>
        <p class="error" role="alert">{{ errorMessage(me.error()) }}</p>
        <button type="button" (click)="me.reload()">Try again</button>
      </main>
    } @else if (user(); as user) {
      <header>
        <strong>Breeze docs</strong>
        @if (user.isAdmin) {
          <nav>
            <a routerLink="/ingestion" routerLinkActive="active">Ingestion</a>
            <a routerLink="/pages" routerLinkActive="active">Pages</a>
            <a routerLink="/search" routerLinkActive="active">Search</a>
            <a routerLink="/users" routerLinkActive="active">Users</a>
          </nav>
        }
        <span class="who">{{ user.name }}</span>
        <button type="button" (click)="auth.signOut()">Sign out</button>
      </header>
      <main>
        @if (user.isAdmin) {
          <router-outlet />
        } @else {
          <h1>No access</h1>
          <p>This site is for administrators. Your account can use the MCP server.</p>
        }
      </main>
    } @else {
      <main><p>Signing in…</p></main>
    }
  `,
})
export class App {
  protected readonly auth = inject(Auth);
  protected readonly errorMessage = errorMessage;
  protected readonly signInError = signal<string | null>(null);

  private readonly ready = signal(false);
  protected readonly me = httpResource<Me>(() => (this.ready() ? `${apiUrl}/me` : undefined));
  protected readonly user = computed(() => (this.me.hasValue() ? this.me.value() : undefined));

  constructor() {
    const router = inject(Router);
    if (location.pathname !== '/callback') {
      this.ready.set(true);
      return;
    }

    this.auth
      .completeSignIn()
      .then(async (returnTo) => {
        await router.navigateByUrl(returnTo, { replaceUrl: true });
        this.ready.set(true);
      })
      .catch((error: unknown) => {
        console.error(error);
        this.signInError.set('Signing in did not work.');
      });
  }
}
