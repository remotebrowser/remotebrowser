import { Hono } from 'hono';
import { eta } from '../../render.js';
import { renderErrorPage, BROWSER_NOT_FOUND } from '../../error-page.js';
import { createCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  buildBrowserUsageBreadcrumbs,
  loadWorkspaceSwitcherItems
} from '../../middleware/workspace.js';
import { getBrowserInstanceByPublicId } from '../../models/browsers.js';
import { loadUsageReport } from '../usage/report.js';

export const routes = new Hono();

// Allow any status, since usage is kept after termination.
routes.get('/:browserId/usage', requireUser, requireWorkspaceRole('User'), async (c) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const found = await getBrowserInstanceByPublicId({
    workspaceId: workspace.id,
    publicId: c.req.param('browserId'),
    personalWorkspaceRepair: workspace.isPersonal ? { userId: user.id, email: user.email } : null
  });
  const browser = found.error ? null : found.data;
  if (!browser) {
    return renderErrorPage(c, 404, BROWSER_NOT_FOUND);
  }
  const report = await loadUsageReport(c, {
    path: `/browsers/${browser.publicId}/usage`,
    browserInstanceId: browser.browserInstanceId
  });

  // htmx refreshes get a different response, without the animation.
  c.header('Vary', 'HX-Request');
  return c.html(
    eta.render('browsers/usage', {
      ...report,
      email: user.email,
      csrfToken: createCsrfToken(c),
      workspace,
      workspaces: await loadWorkspaceSwitcherItems(c),
      breadcrumbs: buildBrowserUsageBreadcrumbs(browser.publicId, browser.browserName),
      browser
    })
  );
});
