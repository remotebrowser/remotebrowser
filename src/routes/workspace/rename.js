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
import { renameWorkspace } from '../../models/workspaces.js';
import { formString } from '../../form.js';

export const routes = new Hono();

const renderWorkspaceRename = async (c, data = {}) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  return eta.render('workspace/rename', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    error: null,
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    breadcrumbs: buildCollaboratorsBreadcrumbs(workspace, 'Rename'),
    name: workspace.name,
    ...data
  });
};

routes.get('/rename', requireUser, requireWorkspaceRole('Owner'), requireSharedWorkspace, async (c) =>
  c.html(await renderWorkspaceRename(c))
);

routes.post(
  '/rename',
  requireUser,
  requireWorkspaceRole('Owner'),
  requireSharedWorkspace,
  requireSubmittedWorkspace,
  async (c) => {
    const body = await c.req.parseBody();
    const name = formString(body.name).trim();
    if (!verifyCsrfToken(c, body.csrf)) {
      return c.html(await renderWorkspaceRename(c, { name, error: 'Your session expired. Please try again.' }), 403);
    }
    if (!name || name.length > 80) {
      return c.html(
        await renderWorkspaceRename(c, { name, error: 'A workspace name (up to 80 characters) is required.' }),
        400
      );
    }
    const user = c.get('user');
    const workspace = c.get('workspace');
    const renamed = await renameWorkspace({ workspaceId: workspace.id, name });
    if (renamed.error || !renamed.data) {
      consola.error('renameWorkspace failed:', renamed.error);
      return c.html(
        await renderWorkspaceRename(c, { name, error: 'Unable to rename the workspace. Please try again.' }),
        400
      );
    }
    consola.info('RENAME_WORKSPACE', {
      'event.domain': 'workspace',
      'user.id': user.id,
      'user.email': user.email,
      'workspace.id': workspace.id,
      'workspace.name': name,
      'workspace.previous_name': workspace.name
    });
    return c.redirect('/workspace', 303);
  }
);
