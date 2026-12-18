import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../../../render.js';
import { createCsrfToken, verifyCsrfToken } from '../../../auth/csrf.js';
import { requireUser } from '../../../middleware/auth.js';
import {
  requireWorkspaceRole,
  requireSharedWorkspace,
  requireSubmittedWorkspace,
  buildCollaboratorsBreadcrumbs,
  loadWorkspaceSwitcherItems
} from '../../../middleware/workspace.js';
import {
  createInvitation,
  deleteInvitation,
  getInvitation,
  listCollaboratorsByWorkspace,
  replaceInvitationLink
} from '../../../models/workspaces.js';
import { sendInviteLink } from '../../../auth/magic.js';
import { formString } from '../../../form.js';
import { isEmailAddress } from '../../../email.js';
import { absoluteOrigin } from '../../../origin.js';
import { renderCollaborators } from '../render.js';

export const routes = new Hono();

const discardUnsentInvitation = async ({ workspaceId, email }) => {
  const removed = await deleteInvitation({ workspaceId, email });
  if (removed.error) {
    consola.error('deleteInvitation failed:', removed.error);
  }
};

// Invited collaborators always join as a User; an Admin can promote them from the
// collaborators page once they have claimed the invite.
const INVITE_ROLE = 'User';

const emailFrom = (value) => formString(value).trim().toLowerCase();

const collaboratorsWith = (kind, email) => `/workspace?${kind}=${encodeURIComponent(email)}`;

const logInviteEvent = (c, event, email) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  consola.info(event, {
    'event.domain': 'workspace',
    'user.id': user.id,
    'user.email': user.email,
    'workspace.id': workspace.id,
    'workspace.name': workspace.name,
    'collaborator.email': email
  });
};

const sendInvite = async (c, email) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const sent = await sendInviteLink(email, {
    origin: absoluteOrigin(c),
    inviterEmail: user.email,
    workspaceName: workspace.name
  });
  if (sent.error) {
    consola.error('sendInviteLink failed:', sent.error);
    return sent;
  }
  const recorded = await replaceInvitationLink({
    workspaceId: workspace.id,
    email,
    token: sent.data.token,
    expires: sent.data.expires,
    invitedByEmail: user.email
  });
  if (recorded.error) {
    consola.error('replaceInvitationLink failed:', recorded.error);
  }
  return sent;
};

const renderWorkspaceInvite = async (c, data = {}) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  return eta.render('workspace/invite', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    error: null,
    invitedEmail: '',
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    breadcrumbs: buildCollaboratorsBreadcrumbs(workspace, 'Invite'),
    ...data
  });
};

routes.get('/', requireUser, requireWorkspaceRole('Admin'), requireSharedWorkspace, (c) => {
  const invitedEmail = emailFrom(c.req.query('email'));
  return c.html(renderWorkspaceInvite(c, { invitedEmail: isEmailAddress(invitedEmail) ? invitedEmail : '' }));
});

routes.post(
  '/',
  requireUser,
  requireWorkspaceRole('Admin'),
  requireSharedWorkspace,
  requireSubmittedWorkspace,
  async (c) => {
    const body = await c.req.parseBody();
    if (!verifyCsrfToken(c, body.csrf)) {
      return c.html(renderWorkspaceInvite(c, { error: 'Your session expired. Please try again.' }), 403);
    }
    const email = emailFrom(body.email);
    if (!isEmailAddress(email)) {
      return c.html(renderWorkspaceInvite(c, { error: 'A valid email address is required.' }), 400);
    }
    const workspace = c.get('workspace');
    const roster = await listCollaboratorsByWorkspace({ workspaceId: workspace.id });
    if (roster.data.some((collaborator) => collaborator.email === email)) {
      return c.html(renderWorkspaceInvite(c, { error: 'That person is already a collaborator.' }), 400);
    }
    const created = await createInvitation({
      workspaceId: workspace.id,
      email,
      role: INVITE_ROLE,
      workspaceName: workspace.name
    });
    if (created.error) {
      consola.error('createInvitation failed:', created.error);
      return c.html(renderWorkspaceInvite(c, { error: 'Unable to send the invite. Please try again.' }), 400);
    }
    logInviteEvent(c, 'INVITE_COLLABORATOR', email);
    const isNewInvite = created.data.created;
    const sent = await sendInvite(c, email);
    if (sent.error) {
      if (isNewInvite) {
        await discardUnsentInvitation({ workspaceId: workspace.id, email });
      }
      const error = isNewInvite
        ? `We could not send the invite email to ${email}, so no invite was saved. Please try again.`
        : `We could not send a new invite email to ${email}. The earlier invite is still pending.`;
      return c.html(renderWorkspaceInvite(c, { error, invitedEmail: email }), 502);
    }
    return c.redirect(collaboratorsWith(isNewInvite ? 'invited' : 'resent', email), 303);
  }
);

const managePendingInvite = (handle) => [
  requireUser,
  requireWorkspaceRole('Admin'),
  requireSharedWorkspace,
  requireSubmittedWorkspace,
  async (c) => {
    const body = await c.req.parseBody();
    if (!verifyCsrfToken(c, body.csrf)) {
      return c.html(await renderCollaborators(c, { error: 'Your session expired. Please try again.' }), 403);
    }
    const email = emailFrom(body.email);
    const invitation = await getInvitation({ workspaceId: c.get('workspace').id, email });
    if (invitation.error) {
      consola.error('getInvitation failed:', invitation.error);
    }
    if (!invitation.data) {
      return c.html(await renderCollaborators(c, { error: `There is no pending invite for ${email}.` }), 400);
    }
    return handle(c, email);
  }
];

routes.post(
  '/resend',
  ...managePendingInvite(async (c, email) => {
    logInviteEvent(c, 'RESEND_INVITE', email);
    const sent = await sendInvite(c, email);
    if (sent.error) {
      return c.html(
        await renderCollaborators(c, { error: `We could not send a new link to ${email}. Please try again.` }),
        502
      );
    }
    return c.redirect(collaboratorsWith('resent', email), 303);
  })
);

routes.post(
  '/delete',
  ...managePendingInvite(async (c, email) => {
    const removed = await deleteInvitation({ workspaceId: c.get('workspace').id, email });
    if (removed.error) {
      consola.error('deleteInvitation failed:', removed.error);
      return c.html(await renderCollaborators(c, { error: 'Unable to delete the invite. Please try again.' }), 500);
    }
    logInviteEvent(c, 'DELETE_INVITE', email);
    return c.redirect(collaboratorsWith('deleted', email), 303);
  })
);
