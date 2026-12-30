import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../render.js';
import { createCsrfToken, verifyCsrfToken, rotateCsrfId } from '../auth/csrf.js';
import { signInWithEmailLink } from '../auth/magic.js';
import { readUnverifiedNonce, identifyNonceEvenIfExpired } from '../auth/nonce.js';
import {
  readSigninEmailCookie,
  clearSigninEmailCookie,
  setSessionCookie,
  readReturnToCookie,
  clearReturnToCookie,
  setActiveWorkspace
} from '../auth/session.js';
import { currentUser } from '../middleware/auth.js';
import { findOrCreateUser, signinCodeExists } from '../models/users.js';
import { claimInvitationsForUser, ensurePersonalWorkspace, findInvitationByLinkToken } from '../models/workspaces.js';
import { formString } from '../form.js';
import { isEmailAddress } from '../email.js';

export const routes = new Hono();

const renderContinue = (c, data = {}) =>
  eta.render('continue', {
    error: null,
    // A dead link cannot be retried with the same nonce, so the form is
    // replaced by a link back to /signin for a fresh one.
    linkInvalid: false,
    wrongAccountEmail: '',
    invitation: null,
    inviteLinkDead: false,
    csrfToken: createCsrfToken(c),
    nonce: '',
    email: '',
    resendEmail: '',
    ...data
  });

const linkMayBeUsable = async (nonce) => {
  const unverified = readUnverifiedNonce(nonce);
  if (!unverified) return false;
  const exists = await signinCodeExists({ token: unverified.token });
  if (exists.error) {
    consola.error('signinCodeExists failed:', exists.error);
    return true;
  }
  return exists.data;
};

const invitationForLink = async (nonce) => {
  const link = identifyNonceEvenIfExpired(nonce);
  if (!link) return null;
  const found = await findInvitationByLinkToken({ token: link.token });
  if (found.error) {
    consola.error('findInvitationByLinkToken failed:', found.error);
    return null;
  }
  return found.data && link.isSignedFor(found.data.email) ? found.data : null;
};

const joinInvitedWorkspaces = async ({ userId, email }) => {
  const result = await claimInvitationsForUser({ userId, email });
  if (result.error) {
    consola.error('claimInvitationsForUser (listInvitationsByEmail) failed:', result.error);
    return null;
  }
  for (const failure of result.data.failed) {
    consola.error(`claimInvitationsForUser (${failure.step}) failed:`, failure.error);
  }
  return result.data.newestWorkspaceId;
};

const afterJoin = (joinedWorkspaceId) => (joinedWorkspaceId ? '/workspaces' : '/');

const openLinkSignedIn = async (c, user, nonce) => {
  const linkUsedUp = await signInWithEmailLink(user.email, nonce);
  if (linkUsedUp.error === 'INVALID_NONCE' && (await linkMayBeUsable(nonce))) {
    return c.html(renderContinue(c, { nonce, wrongAccountEmail: user.email }), 403);
  }
  if (linkUsedUp.error) {
    const invitation = await invitationForLink(nonce);
    if (invitation?.email !== user.email) {
      return c.redirect('/', 303);
    }
  }
  const joinedWorkspaceId = await joinInvitedWorkspaces({ userId: user.id, email: user.email });
  if (joinedWorkspaceId) {
    setActiveWorkspace(c, joinedWorkspaceId);
  }
  return c.redirect(afterJoin(joinedWorkspaceId), 303);
};

routes.get('/', async (c) => {
  const nonce = c.req.query('nonce') || '';
  const user = await currentUser(c);
  if (user) {
    return openLinkSignedIn(c, user, nonce);
  }
  const email = readSigninEmailCookie(c) || '';
  const [invitation, usable] = await Promise.all([invitationForLink(nonce), linkMayBeUsable(nonce)]);
  if (!usable) {
    if (invitation) {
      return c.html(renderContinue(c, { invitation, inviteLinkDead: true }));
    }
    return c.html(
      renderContinue(c, {
        email,
        resendEmail: email,
        linkInvalid: true,
        error: 'The sign-in link is invalid or has expired.'
      })
    );
  }
  return c.html(renderContinue(c, { nonce, email, invitation }));
});

routes.post('/', async (c) => {
  const body = await c.req.parseBody();
  if (!verifyCsrfToken(c, body.csrf)) {
    return c.html(
      renderContinue(c, {
        nonce: formString(body.nonce),
        email: formString(body.email),
        error: 'Your session expired. Please try again.'
      }),
      403
    );
  }
  const email = formString(body.email).trim().toLowerCase();
  const nonce = formString(body.nonce);
  if (!isEmailAddress(email) || !nonce) {
    return c.html(
      renderContinue(c, { nonce, email, linkInvalid: true, error: 'The sign-in link is invalid or has expired.' }),
      400
    );
  }
  const verified = await signInWithEmailLink(email, nonce);
  if (verified.error) {
    consola.error('signInWithEmailLink failed:', verified.error);
    return c.html(
      renderContinue(c, { nonce, email, linkInvalid: true, error: 'The sign-in link is invalid or has expired.' }),
      401
    );
  }
  const claimEmail = verified.data.email;
  const user = await findOrCreateUser({ email: claimEmail });
  if (user.error) {
    consola.error('findOrCreateUser failed:', user.error);
    return c.html(renderContinue(c, { nonce, email, error: 'Unable to sign you in. Please try again.' }), 500);
  }
  const { id, publicId, isNewUser } = user.data;
  // New users get a workspace here; a failure retries on the next page view.
  if (isNewUser) {
    const workspace = await ensurePersonalWorkspace({
      userId: id,
      email: claimEmail,
      personalWorkspaceId: null
    });
    if (workspace.error) {
      consola.error('ensurePersonalWorkspace failed:', workspace.error);
    }
  }
  const joinedWorkspaceId = await joinInvitedWorkspaces({ userId: id, email: claimEmail });
  clearSigninEmailCookie(c);
  // CSRF token was for anonymous visitor; rotate before auth session.
  rotateCsrfId(c);
  const session = { publicId, email: claimEmail, issuedAt: Date.now(), lastActiveAt: Date.now() };
  if (joinedWorkspaceId) {
    session.activeWorkspaceId = joinedWorkspaceId;
  }
  setSessionCookie(c, session);
  consola.info('SIGNIN', { 'event.domain': 'user', 'user.id': id, 'user.email': claimEmail });
  // Back to the page that asked for sign-in, e.g. the CLI's approval page.
  const returnTo = readReturnToCookie(c);
  clearReturnToCookie(c);
  return c.redirect(returnTo || afterJoin(joinedWorkspaceId), 303);
});
