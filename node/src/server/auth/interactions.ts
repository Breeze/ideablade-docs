// Sign-in and consent. oidc-provider sends the browser to /interaction/<uid> when it needs either,
// and these routes send it back once the user has answered.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import type Provider from 'oidc-provider';
import { settings } from '../settings.ts';
import { page } from './pages.ts';
import { adminClientId, escapeHtml, isLoopbackRedirect, scopeFor } from './provider.ts';
import { findUser, signIn } from './users.ts';

/**
 * Each form carries a value tied to its interaction, so a form posted from another site is
 * refused (as well as oidc-provider's SameSite cookies). A restart makes open forms invalid,
 * which only means signing in again.
 */
const formKey = randomBytes(32);
const formToken = (uid: string) => createHmac('sha256', formKey).update(uid).digest('base64url');
function validFormToken(uid: string, value: unknown): boolean {
  const expected = Buffer.from(formToken(uid));
  const actual = Buffer.from(typeof value === 'string' ? value : '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function loginPage(uid: string, error?: string, email = ''): string {
  return page(
    'Sign in',
    `<h1>Sign in to IdeaBlade docs</h1>
<form method="post" action="/interaction/${uid}/login">
  <input type="hidden" name="form" value="${formToken(uid)}" />
  ${error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : ''}
  <label for="email">Email</label>
  <input id="email" name="Email" type="email" autocomplete="username" required autofocus value="${escapeHtml(email)}" />
  <label for="password">Password</label>
  <input id="password" name="Password" type="password" autocomplete="current-password" required />
  <button type="submit">Sign in</button>
</form>`,
  );
}

function consentPage(uid: string, clientName: string, clientId: string, redirectUri: string, userName: string): string {
  const redirect = URL.parse(redirectUri);
  const documentHost = clientId.startsWith('https://') ? URL.parse(clientId)?.host : undefined;
  const name = escapeHtml(clientName);
  return page(
    'Allow access',
    `<h1>Allow access to the IdeaBlade docs?</h1>
<p><strong>${name}</strong> wants to search and read the IdeaBlade documentation as <strong>${escapeHtml(userName)}</strong>.</p>
${documentHost ? `<p>Its identity comes from <code>${escapeHtml(documentHost)}</code>.</p>` : '<p>It chose this name itself. Nobody has checked it.</p>'}
<p>You will be sent to <code>${escapeHtml(redirect?.host ?? redirectUri)}</code>.</p>
${isLoopbackRedirect(redirectUri) ? `<p class="warning">That is a program on this computer, and any program here can claim to be ${name}. Allow this only if you have just started signing in from it.</p>` : ''}
<form method="post" action="/interaction/${uid}/consent">
  <input type="hidden" name="form" value="${formToken(uid)}" />
  <button type="submit" name="consent" value="allow">Allow</button>
  <button type="submit" name="consent" value="deny">Cancel</button>
</form>`,
  );
}

const expired = (response: Response) =>
  response
    .status(400)
    .type('html')
    .send(page('Sign-in expired', '<h1>This sign-in has expired</h1><p>Start again from the application.</p>'));

export function interactionRoutes(provider: Provider): express.Router {
  const router = express.Router();
  const form = express.urlencoded({ extended: false, limit: '16kb' });

  /** The interaction, or null after answering that it has expired or isn't this browser's. */
  async function details(request: Request, response: Response) {
    try {
      return await provider.interactionDetails(request, response);
    } catch {
      expired(response);
      return null;
    }
  }

  router.get('/interaction/:uid', async (request, response, next: NextFunction) => {
    try {
      const interaction = await details(request, response);
      if (!interaction) return;
      const { uid, prompt, params, session } = interaction;
      if (prompt.name === 'login') return void response.type('html').send(loginPage(uid));

      const clientId = String(params.client_id);
      const client = await provider.Client.find(clientId);
      const user = session?.accountId ? await findUser(session.accountId) : undefined;
      if (!client || !user) return expired(response);
      response
        .type('html')
        .send(consentPage(uid, client.clientName ?? clientId, clientId, String(params.redirect_uri), user.email));
    } catch (error) {
      next(error);
    }
  });

  router.post('/interaction/:uid/login', form, async (request, response, next: NextFunction) => {
    try {
      const interaction = await details(request, response);
      if (!interaction) return;
      if (interaction.prompt.name !== 'login' || !validFormToken(interaction.uid, request.body?.form))
        return void response.status(400).type('html').send(loginPage(interaction.uid, 'Please sign in again.'));

      const email = String(request.body.Email ?? '');
      const result = await signIn(email, String(request.body.Password ?? ''));
      if (result === null || result === 'locked') {
        const message =
          result === 'locked' ? 'Too many attempts. Try again in a few minutes.' : 'The email or the password is wrong.';
        return void response.type('html').send(loginPage(interaction.uid, message, email));
      }
      await provider.interactionFinished(request, response, { login: { accountId: result.id } }, {
        mergeWithLastSubmission: false,
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/interaction/:uid/consent', form, async (request, response, next: NextFunction) => {
    try {
      const interaction = await details(request, response);
      if (!interaction) return;
      const { uid, prompt, params, session } = interaction;
      if (prompt.name !== 'consent' || !session?.accountId || !validFormToken(uid, request.body?.form))
        return void response.status(400).type('html').send(page('Not allowed', '<h1>That request was not allowed</h1>'));

      if (request.body.consent !== 'allow') {
        return void (await provider.interactionFinished(
          request,
          response,
          { error: 'access_denied', error_description: 'The user did not allow access.' },
          { mergeWithLastSubmission: false },
        ));
      }

      const clientId = String(params.client_id);
      const grant = new provider.Grant({ accountId: session.accountId, clientId });
      const missing = prompt.details as { missingOIDCScope?: string[]; missingResourceScopes?: Record<string, string[]> };
      // offline_access reaches here only with prompt=consent, which Claude Code sends (oidc-provider
      // drops it otherwise). Left out of the grant, it would bring back this consent page after Allow.
      // Nothing else is granted: openid would mean ID tokens, which this server doesn't issue.
      if (missing.missingOIDCScope?.includes('offline_access')) grant.addOIDCScope('offline_access');
      // The resource was checked when the request came in; the scope is the one its kind of client gets.
      const resources = Object.keys(missing.missingResourceScopes ?? {});
      for (const resource of resources.length ? resources : [clientId === adminClientId ? settings.apiResource : settings.mcpResource])
        grant.addResourceScope(resource, scopeFor(clientId));
      const grantId = await grant.save();
      await provider.interactionFinished(request, response, { consent: { grantId } }, { mergeWithLastSubmission: true });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
