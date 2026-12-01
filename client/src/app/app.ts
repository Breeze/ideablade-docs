import { httpResource } from '@angular/common/http';
import { Component, computed, inject, signal } from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { Me, errorMessage } from './api';
import { Auth, apiUrl } from './auth';

@Component({
  selector: 'app-root',
  imports: [RouterLink, RouterLinkActive, RouterOutlet],
  templateUrl: './app.html',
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
