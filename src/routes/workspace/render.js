import { eta } from '../../render.js';
import { createCsrfToken } from '../../auth/csrf.js';
import { hasRole, buildBreadcrumbs, loadWorkspaceSwitcherItems } from '../../middleware/workspace.js';
import { listCollaboratorsByWorkspace, listInvitationsByWorkspace } from '../../models/workspaces.js';

const ROLE_OPTIONS = ['User', 'Admin'];

const clockTime = (ms) => {
  const iso = new Date(ms).toISOString();
  return `<time datetime="${iso}" data-clock>${iso.slice(11, 16)} UTC</time>`;
};

const toInviteRow = (invitation, viewerEmail, now) => ({
  ...invitation,
  linkExpired: invitation.linkExpiresAt === null || invitation.linkExpiresAt <= now,
  linkTime: invitation.linkExpiresAt === null ? null : clockTime(invitation.linkExpiresAt),
  invitedBy: invitation.invitedByEmail && invitation.invitedByEmail !== viewerEmail ? invitation.invitedByEmail : null
});

const noticeConfirmedByInvites = (requested, invitations) => {
  if (!requested) return null;
  const invitation = invitations.find((row) => row.email === requested.email);
  if (requested.kind === 'deleted') return invitation ? null : requested;
  if (!invitation || invitation.linkExpired) return null;
  return { ...requested, role: invitation.role, linkTime: invitation.linkTime };
};

const renderCollaborators = async (c, { notice = null, ...data } = {}) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const rosterPromise = listCollaboratorsByWorkspace({ workspaceId: workspace.id });
  const invitationsPromise = listInvitationsByWorkspace({ workspaceId: workspace.id });
  const rosterResult = await rosterPromise;
  const invitationsResult = await invitationsPromise;
  const canManage = hasRole(workspace.role, 'Admin');
  const now = Date.now();
  const invitations =
    invitationsResult.error || !canManage
      ? []
      : invitationsResult.data.map((invitation) => toInviteRow(invitation, user.email, now));
  return eta.render('workspace/collaborators', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    error: null,
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    roster: rosterResult.error ? [] : rosterResult.data,
    invitations,
    notice: canManage ? noticeConfirmedByInvites(notice, invitations) : null,
    roleOptions: ROLE_OPTIONS,
    canManage,
    isOwner: workspace.role === 'Owner',
    currentUserPublicId: user.publicId,
    breadcrumbs: buildBreadcrumbs(workspace, 'Collaborators'),
    ...data
  });
};

export { renderCollaborators, ROLE_OPTIONS };
