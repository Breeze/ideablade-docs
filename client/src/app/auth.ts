import { HttpErrorResponse, HttpInterceptorFn } from '@angular/common/http';
import { Injectable, inject, isDevMode } from '@angular/core';
import { User, UserManager, WebStorageStateStore } from 'oidc-client-ts';
import { EMPTY, catchError, from, switchMap, throwError } from 'rxjs';

/** The server serves the built client itself; during development the client has its own server. */
export const serverUrl = isDevMode() ? 'http://localhost:5280' : location.origin;
export const apiUrl = `${serverUrl}/api`;

const renewWhenSecondsLeft = 60;

/**
 * Signs in with the authorization code flow and PKCE. This is plain OAuth: there is no ID token,
 * and /api/me says who signed in.
 */
@Injectable({ providedIn: 'root' })
export class Auth {
  private readonly manager = new UserManager({
    authority: `${serverUrl}/`,
    metadataUrl: `${serverUrl}/.well-known/oauth-authorization-server`,
    client_id: 'ideablade-docs-admin',
    redirect_uri: `${location.origin}/callback`,
    post_logout_redirect_uri: `${location.origin}/`,
    scope: 'docs.admin offline_access',
    resource: apiUrl,
    loadUserInfo: false,
    // Renewed when a request needs it, not by a timer.
    automaticSilentRenew: false,
    userStore: new WebStorageStateStore({ store: sessionStorage }),
    stateStore: new WebStorageStateStore({ store: sessionStorage }),
  });

  // Requests that fail together share one sign-in and one renewal: a refresh token works once.
  private signingIn?: Promise<void>;
  private renewing?: Promise<User | null>;

  /** An access token with some time left, or null if the user has to sign in. */
  async getToken(): Promise<string | null> {
    const user = await this.manager.getUser();
    if (!user) return null;
    if ((user.expires_in ?? 0) > renewWhenSecondsLeft) return user.access_token;

    this.renewing ??= this.manager
      .signinSilent()
      .catch(() => null)
      .finally(() => (this.renewing = undefined));
    return (await this.renewing)?.access_token ?? null;
  }

  /** Leaves the application, and returns to the current page after signing in. */
  signIn(): Promise<void> {
    this.signingIn ??= this.manager
      .signinRedirect({ state: location.pathname })
      .catch((error: unknown) => {
        this.signingIn = undefined;
        throw error;
      });
    return this.signingIn;
  }

  /** Handles the return from signing in, and says which page the user came from. */
  async completeSignIn(): Promise<string> {
    const user = await this.manager.signinCallback();
    await this.manager.clearStaleState();
    return typeof user?.state === 'string' ? user.state : '/';
  }

  async signOut(): Promise<void> {
    await this.manager.revokeTokens(['refresh_token', 'access_token']).catch(() => undefined);
    await this.manager.signoutRedirect();
  }
}

/** Adds the token to API requests, and starts a sign-in when there is none or it is refused. */
export const authInterceptor: HttpInterceptorFn = (request, next) => {
  if (!request.url.startsWith(`${apiUrl}/`)) return next(request);

  const auth = inject(Auth);
  // The page is about to be left, so the request never completes.
  const signIn = () => from(auth.signIn()).pipe(switchMap(() => EMPTY));
  return from(auth.getToken()).pipe(
    switchMap((token) =>
      token
        ? next(request.clone({ setHeaders: { Authorization: `Bearer ${token}` } })).pipe(
            catchError((error: unknown) =>
              error instanceof HttpErrorResponse && error.status === 401
                ? signIn()
                : throwError(() => error),
            ),
          )
        : signIn(),
    ),
  );
};
