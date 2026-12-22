import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../../render.js';
import { renderErrorPage, BROWSER_NOT_FOUND } from '../../error-page.js';
import { createCsrfToken, verifyCsrfToken } from '../../auth/csrf.js';
import { setActiveWorkspace } from '../../auth/session.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  requireSubmittedWorkspace,
  sharedWorkspaces,
  buildBrowsersBreadcrumbs
} from '../../middleware/workspace.js';
import { moveBrowserInstance, canMoveBrowser } from '../../models/browsers.js';
import { browserMonitors } from '../../browser.js';
import { recheckApiSessions } from '../api/sessions.js';
import { loadWorkspaces } from '../activate.js';
import { formString } from '../../form.js';
import { redirectAfterSubmit } from './suspend.js';
import { loadBrowser } from './terminate.js';

export const routes = new Hono();

const NOT_A_TARGET = 'You can only move a browser to a shared workspace you belong to.';

const loadMove = async (c) => {
  const user = c.get('user');
  const browser = await loadBrowser(c);
  if (!browser) {
    return { response: renderErrorPage(c, 404, BROWSER_NOT_FOUND) };
  }
  const listed = await loadWorkspaces(user);
  if (listed.error) {
    consola.error('loadWorkspaces failed:', listed.error);
    return { response: renderErrorPage(c, 500) };
  }
  const targets = sharedWorkspaces(user, listed.data);
  if (targets.length === 0) {
    return { response: redirectAfterSubmit(c, `/browsers/${browser.publicId}`) };
  }
  return { browser, workspaces: listed.data, targets };
};

const renderMove = (c, { browser, workspaces, targets }, { status = 200, error = null, body = {} } = {}) => {
  const workspace = c.get('workspace');
  const onlyTarget = targets.length === 1 ? targets[0] : null;
  const submittedTarget = targets.find(({ id }) => id === Number(formString(body.target)));
  return c.html(
    eta.render('browsers/move', {
      email: c.get('user').email,
      csrfToken: createCsrfToken(c),
      workspace,
      workspaces: workspaces.map((item) => ({ ...item, isActive: item.id === workspace.id })),
      breadcrumbs: buildBrowsersBreadcrumbs(browser.browserName),
      browser,
      targets,
      target: onlyTarget ?? submittedTarget,
      error,
      scriptNonce: c.get('secureHeadersNonce')
    }),
    status
  );
};

routes.get('/:browserId/move', requireUser, requireWorkspaceRole('User'), async (c) => {
  const move = await loadMove(c);
  if (move.response) {
    return move.response;
  }
  const { browser } = move;
  if (!canMoveBrowser(browser, c.get('workspace'))) {
    return c.redirect(`/browsers/${browser.publicId}`, 303);
  }
  return renderMove(c, move);
});

routes.post('/:browserId/move', requireUser, requireWorkspaceRole('User'), requireSubmittedWorkspace, async (c) => {
  const body = await c.req.parseBody();
  const user = c.get('user');
  const move = await loadMove(c);
  if (move.response) {
    return move.response;
  }
  const { browser, targets } = move;
  if (!verifyCsrfToken(c, body.csrf)) {
    return renderMove(c, move, {
      status: 403,
      error: 'Your session expired. Please try again.',
      body
    });
  }
  if (!canMoveBrowser(browser, c.get('workspace'))) {
    return renderMove(c, move, {
      status: 409,
      error: `This browser is ${browser.status}, so it cannot be moved.`
    });
  }
  const target = Number(formString(body.target));
  if (!target) {
    return renderMove(c, move, { status: 400, error: 'Choose a shared workspace to move the browser to.', body });
  }
  if (!targets.some(({ id }) => id === target)) {
    return renderMove(c, move, { status: 403, error: NOT_A_TARGET, body });
  }
  const moved = await moveBrowserInstance({
    fromWorkspaceId: user.personalWorkspaceId,
    toWorkspaceId: target,
    publicId: browser.publicId
  });
  if (moved.error === 'NOT_SHARED_TARGET') {
    return renderMove(c, move, { status: 403, error: NOT_A_TARGET, body });
  }
  if (moved.error) {
    consola.error('moveBrowserInstance failed:', moved.error);
    return renderMove(c, move, {
      status: 400,
      error: 'Unable to move the browser. Please try again.',
      body
    });
  }
  browserMonitors.moveBrowserMonitor({ internalBrowserId: browser.internalBrowserId, workspaceId: target });
  recheckApiSessions();
  consola.info('MOVE_BROWSER', {
    'event.domain': 'workspace',
    'user.id': user.id,
    'workspace.id': target,
    'browser.public_id': browser.publicId
  });
  setActiveWorkspace(c, target);
  return redirectAfterSubmit(c, `/browsers/${browser.publicId}?moved=1`);
});
