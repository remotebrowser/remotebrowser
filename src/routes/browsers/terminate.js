import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../../render.js';
import { renderErrorPage, BROWSER_NOT_FOUND, browserForbidden } from '../../error-page.js';
import { createCsrfToken, verifyCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  requireSubmittedWorkspace,
  buildBrowsersBreadcrumbs,
  loadWorkspaceSwitcherItems,
  canTerminateBrowser
} from '../../middleware/workspace.js';
import { getBrowserInstanceByPublicId, deleteBrowserInstance } from '../../models/browsers.js';
import { stopBrowser } from '../../vms.js';
import { browserMonitors } from '../../browser.js';
import { formString } from '../../form.js';
import { busy } from '../../busy.js';

export const routes = new Hono();

// Terminating is instant, so keep the spinner up at least this long.
const MIN_TERMINATE_FEEDBACK = 3000;

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

// Shared with suspend.js, which loads the browser the same way.
const loadBrowser = async (c) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const result = await getBrowserInstanceByPublicId({
    workspaceId: workspace.id,
    publicId: c.req.param('browserId'),
    personalWorkspaceRepair: workspace.isPersonal ? { userId: user.id, email: user.email } : null
  });
  return result.error || !result.data ? null : result.data;
};

// Shared with the REST API. The caller checks canTerminateBrowser first.
const terminateBrowser = async ({ user, workspace, browser, audit = true }) => {
  const { internalBrowserId } = browser;
  if (busy.has(internalBrowserId)) {
    return { error: 'BUSY' };
  }
  busy.add(internalBrowserId);
  try {
    // Keep watching until the VM confirms the stop; if it fails, the browser is still running.
    const stopped = await stopBrowser({ browserId: internalBrowserId });
    if (stopped.error) {
      consola.error('stopBrowser failed:', stopped.error);
      return { error: stopped.error };
    }
    await browserMonitors.stopBrowserMonitor({ internalBrowserId });
    const removedInstance = await deleteBrowserInstance({
      workspaceId: workspace.id,
      browserInstanceId: browser.browserInstanceId
    });
    if (removedInstance.error) {
      consola.error('deleteBrowserInstance failed:', removedInstance.error);
      return { error: removedInstance.error };
    }
  } finally {
    busy.delete(internalBrowserId);
  }
  if (audit) {
    consola.info('TERMINATE_BROWSER', {
      'event.domain': 'browser',
      'user.id': user.id,
      'user.email': user.email,
      'workspace.id': workspace.id,
      'browser.public_id': browser.publicId
    });
  }
  return { data: true };
};

const renderTerminate = async (c, data = {}) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  return eta.render('browsers/terminate', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    error: null,
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    breadcrumbs: buildBrowsersBreadcrumbs(workspace, data.browser.browserName),
    // Set by secureHeaders first; the inline script reads it back for CSP.
    scriptNonce: c.get('secureHeadersNonce'),
    terminated: false,
    ...data
  });
};

routes.get('/:browserId/terminate', requireUser, requireWorkspaceRole('User'), async (c) => {
  const browser = await loadBrowser(c);
  if (!browser) {
    return renderErrorPage(c, 404, BROWSER_NOT_FOUND);
  }
  if (!canTerminateBrowser(browser, c.get('workspace'), c.get('user'))) {
    return renderErrorPage(c, 403, browserForbidden(browser));
  }
  return c.html(renderTerminate(c, { browser }));
});

routes.post(
  '/:browserId/terminate',
  requireUser,
  requireWorkspaceRole('User'),
  requireSubmittedWorkspace,
  async (c) => {
    const startedAt = Date.now();
    const body = await c.req.parseBody();
    const browser = await loadBrowser(c);
    if (!browser) {
      return renderErrorPage(c, 404, BROWSER_NOT_FOUND);
    }
    if (!canTerminateBrowser(browser, c.get('workspace'), c.get('user'))) {
      return renderErrorPage(c, 403, browserForbidden(browser));
    }
    if (!verifyCsrfToken(c, body.csrf)) {
      return c.html(await renderTerminate(c, { browser, error: 'Your session expired. Please try again.' }), 403);
    }
    // The typed name is the only guard; it must match exactly.
    if (formString(body.name).trim() !== browser.browserName) {
      return c.html(
        await renderTerminate(c, { browser, error: 'That name does not match. The browser was not terminated.' }),
        400
      );
    }

    const terminated = await terminateBrowser({ user: c.get('user'), workspace: c.get('workspace'), browser });
    if (terminated.error) {
      return c.html(
        await renderTerminate(c, { browser, error: 'Unable to terminate the browser. Please try again.' }),
        400
      );
    }
    // htmx swaps in the page it gets, so it gets the result; a plain form follows the redirect.
    if (c.req.header('HX-Request') === 'true') {
      const remaining = MIN_TERMINATE_FEEDBACK - (Date.now() - startedAt);
      if (remaining > 0) {
        await wait(remaining);
      }
      return c.html(await renderTerminate(c, { browser, terminated: true }));
    }
    return c.redirect('/browsers', 303);
  }
);

export { loadBrowser, terminateBrowser, MIN_TERMINATE_FEEDBACK };
