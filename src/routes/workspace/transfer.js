import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../../render.js';
import { createCsrfToken, verifyCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  requireSharedWorkspace,
  requireSubmittedWorkspace,
  buildCollaboratorsBreadcrumbs,
  loadWorkspaceSwitcherItems
} from '../../middleware/workspace.js';
import { getCollaborator, transferOwnership } from '../../models/workspaces.js';
import { getUserByPublicId } from '../../models/users.js';
import { formString } from '../../form.js';
import { renderCollaborators } from './render.js';
import { canTransferOwnership } from './permissions.js';

export const routes = new Hono();

const findTransferTarget = async (c, targetPublicId) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  if (!canTransferOwnership({ actingUserPublicId: user.publicId, targetPublicId })) {
    return { error: 'Choose another collaborator to transfer ownership to.' };
  }
  const targetUser = await getUserByPublicId({ publicId: targetPublicId });
  if (targetUser.error || !targetUser.data) {
    return { error: 'That collaborator could not be found.' };
  }
  const target = await getCollaborator({ workspaceId: workspace.id, userId: targetUser.data.id });
  if (target.error || !target.data) {
    return { error: 'That collaborator could not be found.' };
  }
  return { targetUserId: targetUser.data.id, target: target.data };
};

routes.get('/transfer', requireUser, requireWorkspaceRole('Owner'), requireSharedWorkspace, async (c) => {
  const found = await findTransferTarget(c, formString(c.req.query('publicId')));
  if (found.error) {
    return c.html(await renderCollaborators(c, { error: found.error }), 400);
  }
  const user = c.get('user');
  const workspace = c.get('workspace');
  return c.html(
    eta.render('workspace/transfer', {
      email: user.email,
      csrfToken: createCsrfToken(c),
      workspace,
      workspaces: await loadWorkspaceSwitcherItems(c),
      breadcrumbs: buildCollaboratorsBreadcrumbs(workspace, 'Make owner'),
      target: found.target
    })
  );
});

routes.post(
  '/transfer',
  requireUser,
  requireWorkspaceRole('Owner'),
  requireSharedWorkspace,
  requireSubmittedWorkspace,
  async (c) => {
    const body = await c.req.parseBody();
    if (!verifyCsrfToken(c, body.csrf)) {
      return c.html(await renderCollaborators(c, { error: 'Your session expired. Please try again.' }), 403);
    }
    const found = await findTransferTarget(c, formString(body.publicId));
    if (found.error) {
      return c.html(await renderCollaborators(c, { error: found.error }), 400);
    }
    const transferred = await transferOwnership({
      workspaceId: c.get('workspace').id,
      fromUserId: c.get('user').id,
      toUserId: found.targetUserId
    });
    if (transferred.error) {
      consola.error('transferOwnership failed:', transferred.error);
      return c.html(await renderCollaborators(c, { error: 'Unable to transfer ownership. Please try again.' }), 400);
    }
    return c.redirect('/workspace', 303);
  }
);
