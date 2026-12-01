import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../../render.js';
import { createCsrfToken, verifyCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  requireSharedWorkspace,
  requireSubmittedWorkspace,
  hasRole,
  buildCollaboratorsBreadcrumbs,
  loadWorkspaceSwitcherItems
} from '../../middleware/workspace.js';
import { getCollaborator, deleteCollaborator } from '../../models/workspaces.js';
import { getUserByPublicId } from '../../models/users.js';
import { renderCollaborators } from './render.js';
import { outranks } from './permissions.js';
import { recheckApiSessions } from '../api/sessions.js';

export const routes = new Hono();

const findRemovalTarget = async (c) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const targetUser = await getUserByPublicId({ publicId: c.req.param('publicId') });
  if (targetUser.error || !targetUser.data) {
    return { error: 'That collaborator could not be found.', status: 400 };
  }
  const targetUserId = targetUser.data.id;
  const isSelf = targetUserId === user.id;
  const target = await getCollaborator({ workspaceId: workspace.id, userId: targetUserId });
  if (target.error || !target.data) {
    return { error: 'That collaborator could not be found.', status: 400 };
  }
  if (target.data.role === 'Owner') {
    return {
      error: isSelf
        ? 'Transfer ownership before leaving the workspace.'
        : 'The Owner must transfer ownership before being removed.',
      status: 400
    };
  }
  if (!isSelf) {
    if (!hasRole(workspace.role, 'Admin')) {
      return { error: 'Only an Admin or Owner can remove other collaborators.', status: 403 };
    }
    if (!outranks({ actingRole: workspace.role, targetRole: target.data.role })) {
      return { error: 'You cannot remove a collaborator at or above your own rank.', status: 403 };
    }
  }
  return { targetUserId, target: target.data, isSelf };
};

routes.get('/:publicId/remove', requireUser, requireWorkspaceRole('User'), requireSharedWorkspace, async (c) => {
  const found = await findRemovalTarget(c);
  if (found.error) {
    return c.html(await renderCollaborators(c, { error: found.error }), found.status);
  }
  const user = c.get('user');
  const workspace = c.get('workspace');
  return c.html(
    eta.render('workspace/remove', {
      email: user.email,
      csrfToken: createCsrfToken(c),
      workspace,
      workspaces: await loadWorkspaceSwitcherItems(c),
      breadcrumbs: buildCollaboratorsBreadcrumbs(workspace, found.isSelf ? 'Leave' : 'Remove'),
      target: found.target,
      isSelf: found.isSelf
    })
  );
});

routes.post(
  '/:publicId/remove',
  requireUser,
  requireWorkspaceRole('User'),
  requireSharedWorkspace,
  requireSubmittedWorkspace,
  async (c) => {
    const body = await c.req.parseBody();
    if (!verifyCsrfToken(c, body.csrf)) {
      return c.html(await renderCollaborators(c, { error: 'Your session expired. Please try again.' }), 403);
    }
    const found = await findRemovalTarget(c);
    if (found.error) {
      return c.html(await renderCollaborators(c, { error: found.error }), found.status);
    }
    const removed = await deleteCollaborator({
      workspaceId: c.get('workspace').id,
      userId: found.targetUserId
    });
    if (removed.error) {
      consola.error('deleteCollaborator failed:', removed.error);
      return c.html(
        await renderCollaborators(c, { error: 'Unable to remove the collaborator. Please try again.' }),
        400
      );
    }
    // Their keys for this workspace were deleted with them; end what those keys opened.
    recheckApiSessions();
    if (found.isSelf) {
      return c.redirect('/workspaces', 303);
    }
    return c.redirect('/workspace', 303);
  }
);
