import { consola } from 'consola/basic';
import { readSessionCookieFrom, clearSessionCookie, sessionNeedsTouch, setSessionCookie } from '../auth/session.js';
import { getUserByPublicId } from '../models/users.js';
import { ensurePersonalWorkspace } from '../models/workspaces.js';

// The account a session names, or null when it names nobody or was revoked.
// Also used by the CDP relay, which has no Hono context.
const userForSession = async (session) => {
  // The cookie names the account by its public id; the numeric key is resolved
  // here and never leaves the server.
  const profile = await getUserByPublicId({ publicId: session.publicId });
  if (profile.error) {
    return { error: profile.error };
  }
  // No row means the account is gone (for example the database was reset).
  if (!profile.data || session.issuedAt < profile.data.sessionExpirationTimestamp) {
    return { data: null };
  }
  return {
    data: {
      id: profile.data.id,
      publicId: profile.data.publicId,
      email: profile.data.email,
      personalWorkspaceId: profile.data.personalWorkspaceId,
      // The workspace this session is working on. Absent means "none chosen yet", which
      // src/middleware/workspace.js resolves to the visitor's own workspace.
      activeWorkspaceId: session.activeWorkspaceId || null
    }
  };
};

const currentUser = async (c) => {
  const session = readSessionCookieFrom(c);
  if (!session) {
    return null;
  }
  const user = await userForSession(session);
  if (user.error) {
    consola.error('currentUser: could not read the user row:', user.error);
    return null;
  }
  if (!user.data) {
    // Sign out now rather than fail later, e.g. when creating a workspace for
    // a missing owner.
    consola.debug('currentUser: the session names nobody or was revoked, clearing session');
    clearSessionCookie(c);
    return null;
  }

  // Slide the idle window only for sessions that passed every check above.
  if (sessionNeedsTouch(session)) {
    setSessionCookie(c, { ...session, lastActiveAt: Date.now() });
  }

  return user.data;
};

// An XHR follows a 303 itself, so htmx would swap the whole sign-in page into
// the target. HX-Redirect makes htmx load the page instead.
const redirectToSignin = (c) => {
  if (c.req.header('HX-Request') === 'true') {
    c.header('HX-Redirect', '/signin');
    return c.body(null, 401);
  }
  return c.redirect('/signin', 303);
};

// The default guard for any signed-in page.
const requireUser = async (c, next) => {
  const user = await currentUser(c);
  if (!user) {
    return redirectToSignin(c);
  }
  // Every guarded page needs a workspace, so enforce it here once.
  const workspace = await ensurePersonalWorkspace({
    userId: user.id,
    email: user.email,
    personalWorkspaceId: user.personalWorkspaceId
  });
  if (workspace.error) {
    consola.error('ensurePersonalWorkspace failed:', workspace.error);
    return c.text('Unable to prepare your workspace. Please try again.', 503);
  }
  user.personalWorkspaceId = workspace.data.workspaceId;
  c.set('user', user);
  await next();
};

const requireGuest = async (c, next) => {
  const user = await currentUser(c);
  if (user) {
    return c.redirect('/', 303);
  }
  await next();
};

export { userForSession, currentUser, redirectToSignin, requireUser, requireGuest };
