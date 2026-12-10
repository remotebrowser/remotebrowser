import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../../render.js';
import { createCsrfToken, verifyCsrfToken } from '../../auth/csrf.js';
import { setActiveWorkspace } from '../../auth/session.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  requirePersonalWorkspace,
  hasRole,
  buildBrowsersBreadcrumbs,
  loadWorkspaceSwitcherItems
} from '../../middleware/workspace.js';
import { getCollaborator } from '../../models/workspaces.js';
import { loadWorkspaces } from '../activate.js';
import { listBrowserInstancesByWorkspace, moveBrowserInstances, isMovableBrowser } from '../../models/browsers.js';
import { browserMonitors } from '../../browser.js';
import { recheckApiSessions } from '../api/sessions.js';
import { formString } from '../../form.js';

export const routes = new Hono();

const NOT_A_TARGET = 'You can only move browsers to a shared workspace you belong to.';

const loadTargets = async (user) => {
  const listed = await loadWorkspaces(user);
  return listed.error ? [] : listed.data.slice(1);
};

const renderMove = async (c, data = {}) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const [listed, targets, workspaces] = await Promise.all([
    listBrowserInstancesByWorkspace({
      workspaceId: workspace.id,
      personalWorkspaceRepair: { userId: user.id, email: user.email }
    }),
    loadTargets(user),
    loadWorkspaceSwitcherItems(c)
  ]);
  const browsers = (listed.error ? [] : listed.data).filter(isMovableBrowser);
  return eta.render('browsers/move', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    workspace,
    workspaces,
    breadcrumbs: buildBrowsersBreadcrumbs(workspace, 'Move'),
    browsers,
    targets,
    error: null,
    target: targets.length === 1 ? targets[0].id : null,
    scope: 'all',
    selected: [],
    scriptNonce: c.get('secureHeadersNonce'),
    ...data
  });
};

routes.get('/move', requireUser, requireWorkspaceRole('User'), requirePersonalWorkspace, async (c) =>
  c.html(await renderMove(c))
);

routes.post('/move', requireUser, requireWorkspaceRole('User'), requirePersonalWorkspace, async (c) => {
  const body = await c.req.parseBody({ all: true });
  const target = Number(formString(body.target));
  const scope = formString(body.scope) === 'all' ? 'all' : 'selected';
  const selected = [body.browsers ?? []].flat().map(formString).filter(Boolean);
  const fail = async (status, error) =>
    c.html(await renderMove(c, { error, target: target || null, scope, selected }), status);
  if (!verifyCsrfToken(c, formString(body.csrf))) {
    return fail(403, 'Your session expired. Please try again.');
  }
  if (!Number.isSafeInteger(target) || target <= 0) {
    return fail(400, 'Choose a shared workspace to move the browsers to.');
  }
  if (scope === 'selected' && selected.length === 0) {
    return fail(400, 'Choose the browsers to move.');
  }
  const user = c.get('user');
  const seat = await getCollaborator({ workspaceId: target, userId: user.id });
  if (seat.error || !seat.data || !hasRole(seat.data.role, 'User')) {
    return fail(403, NOT_A_TARGET);
  }
  const moved = await moveBrowserInstances({
    fromWorkspaceId: user.personalWorkspaceId,
    toWorkspaceId: target,
    publicIds: scope === 'all' ? [] : selected,
    all: scope === 'all'
  });
  if (moved.error === 'NOT_SHARED_TARGET') {
    return fail(403, NOT_A_TARGET);
  }
  if (moved.error) {
    consola.error('moveBrowserInstances failed:', moved.error);
    return fail(400, 'Unable to move the browsers. Please try again.');
  }
  if (moved.data.length === 0) {
    return fail(400, 'There are no browsers to move.');
  }
  browserMonitors.moveBrowserMonitors({
    internalBrowserIds: moved.data,
    workspaceId: target
  });
  recheckApiSessions();
  consola.info('MOVE_BROWSERS', {
    'event.domain': 'workspace',
    'user.id': user.id,
    'workspace.id': target,
    'browser.count': moved.data.length
  });
  setActiveWorkspace(c, target);
  return c.redirect(`/browsers?moved=${moved.data.length}`, 303);
});
