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
import { transitionBrowserInstanceStatus } from '../../models/browsers.js';
import { suspendBrowser, resumeBrowser } from '../../vms.js';
import { holdBatchGuard, timing as guardTiming } from '../../models/batch-guard.js';
import { withinDeadline } from '../../deadline.js';
import { browserMonitors } from '../../browser.js';
import { captureAllPages } from '../../screenshots.js';
import { loadBrowser } from './terminate.js';
import { renderBrowser } from './show.js';

export const routes = new Hono();

// The pictures of the pages are only nice to have, so a slow page never holds
// up a suspend for longer than this.
const PREVIEW_CAPTURE_TIMEOUT = 5000;

// A picture of each page while the browser still runs, to show while it is
// suspended; none if they take too long.
const capturePreviews = (browserId) =>
  Promise.race([
    captureAllPages(browserId).catch(() => []),
    new Promise((resolve) => setTimeout(() => resolve([]), PREVIEW_CAPTURE_TIMEOUT).unref())
  ]);

// Browsers being suspended or resumed in this process. Both take seconds, and a
// second request for the same VM meanwhile would fight over its QEMU.
const busy = new Set();

// Shared with the REST API. The caller checks canTerminateBrowser first. NOT_RUNNING covers a browser busy being suspended.
const suspendUnguarded = async ({ workspaceId, browser, mark, signal, beforeVm, owner }) => {
  const { browserInstanceId, internalBrowserId } = browser;
  if (browser.status !== 'running' || busy.has(internalBrowserId)) {
    return { error: 'NOT_RUNNING' };
  }
  if (signal?.aborted) {
    return { error: 'GUARD_LOST' };
  }
  busy.add(internalBrowserId);
  try {
    const claimed = await transitionBrowserInstanceStatus({
      workspaceId,
      browserInstanceId,
      fromStatuses: ['running', 'error'],
      toStatus: 'suspended'
    });
    if (!claimed.data) {
      return { error: 'NOT_RUNNING' };
    }
    const undo = async () => {
      const reopened = await transitionBrowserInstanceStatus({
        workspaceId,
        browserInstanceId,
        fromStatuses: ['suspended'],
        toStatus: 'running',
        guard: { key: 'browser:' + browser.publicId, owner }
      });
      if (reopened.data) {
        void browserMonitors.startBrowserMonitor({ workspaceId, browserInstanceId, internalBrowserId });
      }
    };
    let previews;
    try {
      previews = await capturePreviews(internalBrowserId);
      // The monitor would take the VM going away for a crash, and mark the browser as failed.
      await withinDeadline(browserMonitors.stopBrowserMonitor({ internalBrowserId }), guardTiming.deadlineMs);
    } catch (error) {
      await undo();
      throw error;
    }
    const gate = await beforeVm?.().catch(async (error) => {
      await undo();
      throw error;
    });
    if (gate?.error || signal?.aborted) {
      await undo();
      return gate?.error ? gate : { error: 'GUARD_LOST' };
    }
    const suspended = await suspendBrowser({ browserId: internalBrowserId, previews });
    if (suspended.error) {
      consola.error('suspendBrowser failed:', suspended.error);
      // A failed suspend leaves the VM running, so watch it again.
      await undo();
      return { error: suspended.error };
    }
    if (mark) {
      const marked = await mark({
        workspaceId,
        browserInstanceId,
        fromStatuses: ['suspended'],
        toStatus: 'suspended'
      });
      if (!marked.data) {
        consola.error(`Browser ${browserInstanceId} was suspended, but its status could not be marked`);
      }
    }
  } finally {
    busy.delete(internalBrowserId);
  }
  return { data: true };
};

const withGuard = (action, busyError) => async (input) => {
  if (input.guarded) return action(input);
  let result = { error: busyError };
  await holdBatchGuard({ browserId: input.browser.publicId }, async (_, signal, owner) => {
    result = await action({ ...input, signal, owner });
  });
  return result;
};

const suspendBrowserInstance = withGuard(suspendUnguarded, 'BUSY');

// Shared with the REST API, with the same checks as suspendBrowserInstance.
const resumeUnguarded = async ({ workspaceId, browser, mark = transitionBrowserInstanceStatus, signal, beforeVm }) => {
  const { browserInstanceId, internalBrowserId } = browser;
  if (browser.status !== 'suspended') {
    return { error: 'NOT_SUSPENDED' };
  }
  if (busy.has(internalBrowserId)) {
    return { error: 'BUSY' };
  }
  if (signal?.aborted) {
    return { error: 'GUARD_LOST' };
  }
  busy.add(internalBrowserId);
  try {
    const gate = await beforeVm?.();
    if (gate?.error) return gate;
    if (signal?.aborted) return { error: 'GUARD_LOST' };
    const resumed = await resumeBrowser({ browserId: internalBrowserId });
    if (resumed.error) {
      consola.error('resumeBrowser failed:', resumed.error);
      return { error: resumed.error };
    }
    const marked = await mark({
      workspaceId,
      browserInstanceId,
      fromStatuses: ['suspended'],
      toStatus: 'running'
    });
    if (!marked.data) {
      consola.error(`Browser ${browserInstanceId} was resumed, but its status could not be marked`);
    }
  } finally {
    busy.delete(internalBrowserId);
  }
  // Watch the browser again; best-effort, as at launch.
  void browserMonitors.startBrowserMonitor({ workspaceId, browserInstanceId, internalBrowserId }).then((monitored) => {
    if (monitored.error) {
      consola.error(`Unable to monitor browser ${browserInstanceId}: ${monitored.error}`);
    }
  });
  return { data: true };
};

const resumeBrowserInstance = withGuard(resumeUnguarded, 'BUSY');

const renderSuspend = async (c, data = {}) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  return eta.render('browsers/suspend', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    error: null,
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    breadcrumbs: buildBrowsersBreadcrumbs(data.browser.browserName),
    // Set by secureHeaders first; the inline script reads it back for CSP.
    scriptNonce: c.get('secureHeadersNonce'),
    ...data
  });
};

// Loads the browser for a suspend or resume, or answers why not.
const loadManagedBrowser = async (c) => {
  const browser = await loadBrowser(c);
  if (!browser) {
    return { response: renderErrorPage(c, 404, BROWSER_NOT_FOUND) };
  }
  if (!canTerminateBrowser(browser, c.get('workspace'), c.get('user'))) {
    return { response: renderErrorPage(c, 403, browserForbidden(browser)) };
  }
  return { browser };
};

const logAction = (c, event, browser) => {
  const user = c.get('user');
  consola.info(event, {
    'event.domain': 'browser',
    'user.id': user.id,
    'user.email': user.email,
    'workspace.id': c.get('workspace').id,
    'browser.public_id': browser.publicId
  });
};

routes.get('/:browserId/suspend', requireUser, requireWorkspaceRole('User'), async (c) => {
  const { browser, response } = await loadManagedBrowser(c);
  if (response) {
    return response;
  }
  // Only a running browser can be suspended; its page shows what it is instead.
  if (browser.status !== 'running') {
    return c.redirect(`/browsers/${browser.publicId}`, 303);
  }
  return c.html(renderSuspend(c, { browser }));
});

routes.post('/:browserId/suspend', requireUser, requireWorkspaceRole('User'), requireSubmittedWorkspace, async (c) => {
  const body = await c.req.parseBody();
  const { browser, response } = await loadManagedBrowser(c);
  if (response) {
    return response;
  }
  if (!verifyCsrfToken(c, body.csrf)) {
    return c.html(await renderSuspend(c, { browser, error: 'Your session expired. Please try again.' }), 403);
  }
  const suspended = await suspendBrowserInstance({ workspaceId: c.get('workspace').id, browser });
  if (suspended.error === 'NOT_RUNNING') {
    return c.html(
      await renderSuspend(c, { browser, error: 'This browser is not running, so it cannot be suspended.' }),
      409
    );
  }
  if (suspended.error === 'BUSY') {
    return c.html(await renderSuspend(c, { browser, error: 'This browser is already being changed.' }), 409);
  }
  if (suspended.error) {
    return c.html(await renderSuspend(c, { browser, error: 'Unable to suspend the browser. Please try again.' }), 400);
  }
  logAction(c, 'SUSPEND_BROWSER', browser);
  // htmx follows a redirect without changing the address bar, so ask it to navigate.
  if (c.req.header('HX-Request') === 'true') {
    return c.body(null, 204, { 'HX-Redirect': `/browsers/${browser.publicId}` });
  }
  return c.redirect(`/browsers/${browser.publicId}`, 303);
});

// No confirmation page: resuming loses nothing, so the button on the browser's page acts at once.
routes.post('/:browserId/resume', requireUser, requireWorkspaceRole('User'), requireSubmittedWorkspace, async (c) => {
  const body = await c.req.parseBody();
  const { browser, response } = await loadManagedBrowser(c);
  if (response) {
    return response;
  }
  if (!verifyCsrfToken(c, body.csrf)) {
    return c.html(await renderBrowser(c, { error: 'Your session expired. Please try again.' }), 403);
  }
  // Already resumed, e.g. by a double click: the page shows it running.
  if (browser.status !== 'suspended') {
    return c.redirect(`/browsers/${browser.publicId}`, 303);
  }
  const resumed = await resumeBrowserInstance({ workspaceId: c.get('workspace').id, browser });
  if (resumed.error === 'BUSY') {
    return c.html(await renderBrowser(c, { error: 'This browser is already being resumed.' }), 409);
  }
  if (resumed.error) {
    return c.html(await renderBrowser(c, { error: 'Unable to resume the browser. Please try again.' }), 400);
  }
  logAction(c, 'RESUME_BROWSER', browser);
  // htmx follows a redirect without changing the address bar, so ask it to navigate.
  if (c.req.header('HX-Request') === 'true') {
    return c.body(null, 204, { 'HX-Redirect': `/browsers/${browser.publicId}` });
  }
  return c.redirect(`/browsers/${browser.publicId}`, 303);
});

export { suspendBrowserInstance, resumeBrowserInstance };
