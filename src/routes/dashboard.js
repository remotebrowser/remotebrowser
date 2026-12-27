import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../render.js';
import { createCsrfToken } from '../auth/csrf.js';
import { requireUser } from '../middleware/auth.js';
import { requireWorkspaceRole, requirePolledWorkspace, loadWorkspaceSwitcherItems } from '../middleware/workspace.js';
import { listBrowserInstancesByWorkspace } from '../models/browsers.js';
import { countApiKeysByUser } from '../models/apikeys.js';
import { seesAllApiKeys, atApiKeyLimit } from './apikeys/index.js';
import { loadCliSessions, seesAllCliSessions } from './cli/show.js';
import { summarizeBrowserInstance } from './browsers/grid.js';
import { loadUsageSummary } from './usage/report.js';

export const routes = new Hono();

// Dashboard shows only live browsers; the /browsers list covers stopped ones.
const CURRENT_STATUSES = new Set(['starting', 'running']);

const DASHBOARD_GRID_SLOTS = 6;

const browsersBesideMoreTile = (browsers) =>
  browsers.length > DASHBOARD_GRID_SLOTS ? browsers.slice(0, DASHBOARD_GRID_SLOTS - 1) : browsers;

const renderDashboard = async (c) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const listResult = await listBrowserInstancesByWorkspace({
    workspaceId: workspace.id,
    personalWorkspaceRepair: workspace.isPersonal ? { userId: user.id, email: user.email } : null
  });
  const instances = listResult.error ? [] : listResult.data;
  // Only a count: the keys themselves are listed on /api-keys.
  const apiKeyCount = await countApiKeysByUser({ workspaceId: workspace.id, userId: user.id });
  if (apiKeyCount.error) {
    consola.error('API could not count the keys', { 'event.domain': 'api', 'error.type': String(apiKeyCount.error) });
  }
  const liveBrowsers = instances.filter((instance) => CURRENT_STATUSES.has(instance.status));
  const shown = browsersBesideMoreTile(liveBrowsers);
  const browsers = shown.map(summarizeBrowserInstance);
  const cliSessions = await loadCliSessions(c);
  return eta.render('workspace/index', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    browsers,
    moreBrowserCount: liveBrowsers.length - shown.length,
    browserCount: instances.length,
    // Null when the count failed, which leaves the sentence out.
    apiKeyCount: apiKeyCount.error ? null : apiKeyCount.data,
    // An Admin with no keys of their own has no link to /api-keys, so they get a button.
    canManageAllApiKeys: seesAllApiKeys(workspace),
    // Offered too when the count failed: the generate page checks again.
    canGenerateApiKey: Boolean(apiKeyCount.error) || !atApiKeyLimit(workspace, apiKeyCount.data),
    // Null when the sum failed, which leaves the numbers out.
    usage: await loadUsageSummary({ workspaceId: workspace.id }),
    // Do not replay the animation on each htmx refresh.
    animateUsage: c.req.header('HX-Request') !== 'true',
    cliSessions,
    showClients: browsers.length > 0 || cliSessions.length > 0,
    showCliSessionCreator: seesAllCliSessions(workspace),
    scriptNonce: c.get('secureHeadersNonce'),
    screenshotCacheBust: Math.floor(Date.now() / 1000)
  });
};

// Session workspace dashboard; requireUser guarantees the workspace exists.
routes.get('/', requireUser, requireWorkspaceRole('User'), requirePolledWorkspace, async (c) => {
  // The usage bars differ for htmx requests, so caches must keep both.
  c.header('Vary', 'HX-Request');
  return c.html(await renderDashboard(c));
});
