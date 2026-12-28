import { Hono } from 'hono';
import { eta } from '../../render.js';
import { createCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import { requireWorkspaceRole, buildBreadcrumbs, loadWorkspaceSwitcherItems } from '../../middleware/workspace.js';
import { listNetworkUsageByBrowser } from '../../models/network-usage.js';
import { formatBytes } from './chart.js';
import { loadUsageReport, logFailure } from './report.js';

export const routes = new Hono();

routes.get('/', requireUser, requireWorkspaceRole('User'), async (c) => {
  const workspace = c.get('workspace');
  const report = await loadUsageReport(c, { path: '/usage' });
  const byBrowser = await listNetworkUsageByBrowser({ workspaceId: workspace.id, from: report.from, to: report.to });
  if (byBrowser.error) logFailure('list the usage by browser', byBrowser.error);

  // htmx refreshes get a different response, without the animation.
  c.header('Vary', 'HX-Request');
  return c.html(
    eta.render('usage/index', {
      ...report,
      email: c.get('user').email,
      csrfToken: createCsrfToken(c),
      workspace,
      workspaces: await loadWorkspaceSwitcherItems(c),
      breadcrumbs: buildBreadcrumbs('Network usage'),
      failed: report.failed || Boolean(byBrowser.error),
      browsers: (byBrowser.data ?? []).map((row) => ({
        browserName: row.browserName,
        status: row.status,
        href: row.publicId ? `/browsers/${row.publicId}/usage?range=${report.range}` : null,
        rx: formatBytes(row.rxBytes),
        tx: formatBytes(row.txBytes),
        total: formatBytes(row.rxBytes + row.txBytes)
      }))
    })
  );
});
