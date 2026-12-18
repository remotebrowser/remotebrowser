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
import { createInvitation, deleteInvitation, listCollaboratorsByWorkspace } from '../../../models/workspaces.js';
import { sendInviteLink } from '../../../auth/magic.js';
import { formString } from '../../../form.js';
import { isEmailAddress } from '../../../email.js';
import { absoluteOrigin } from '../../../origin.js';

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

routes.get('/', requireUser, requireWorkspaceRole('Admin'), requireSharedWorkspace, (c) =>
  c.html(renderWorkspaceInvite(c))
);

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
    const email = formString(body.email).trim().toLowerCase();
    if (!isEmailAddress(email)) {
      return c.html(renderWorkspaceInvite(c, { error: 'A valid email address is required.' }), 400);
    }
    const user = c.get('user');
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
    consola.info('INVITE_COLLABORATOR', {
      'event.domain': 'workspace',
      'user.id': user.id,
      'user.email': user.email,
      'workspace.id': workspace.id,
      'workspace.name': workspace.name,
      'collaborator.email': email
    });
    const sent = await sendInviteLink(email, {
      origin: absoluteOrigin(c),
      inviterEmail: user.email,
      workspaceName: workspace.name
    });
    if (sent.error) {
      consola.error('sendInviteLink failed:', sent.error);
      const isNewInvite = created.data.created;
      if (isNewInvite) {
        await discardUnsentInvitation({ workspaceId: workspace.id, email });
      }
      const error = isNewInvite
        ? `We could not send the invite email to ${email}, so no invite was saved. Please try again.`
        : `We could not send a new invite email to ${email}. The earlier invite is still pending.`;
      return c.html(renderWorkspaceInvite(c, { error, invitedEmail: email }), 502);
    }
    // Confirmation URL so a reload never re-sends; email is in the query string.
    return c.redirect(`/workspace/invite/sent?email=${encodeURIComponent(email)}`, 303);
  }
);
