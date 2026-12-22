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
import { sumNetworkUsage } from '../models/network-usage.js';
import { DEFAULT_RANGE, RANGES, formatBytes, usageWindow } from './usage/chart.js';

export const routes = new Hono();

// Dashboard shows only live browsers; the /browsers list covers stopped ones.
const CURRENT_STATUSES = new Set(['starting', 'running']);

const DASHBOARD_GRID_SLOTS = 6;

const browsersBesideMoreTile = (browsers) =>
  browsers.length > DASHBOARD_GRID_SLOTS ? browsers.slice(0, DASHBOARD_GRID_SLOTS - 1) : browsers;

const barLength = (bytes, other) => (bytes > 0 ? Math.max(1, Math.round((100 * bytes) / Math.max(bytes, other))) : 0);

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
  // Same window as the default range of /usage, so the numbers match there.
  const usage = await sumNetworkUsage({
    workspaceId: workspace.id,
    ...usageWindow({ now: Date.now(), range: DEFAULT_RANGE })
  });
  if (usage.error) {
    consola.error('USAGE could not sum the usage', { 'event.domain': 'usage', 'error.type': String(usage.error) });
  }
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
    usage: usage.error
      ? null
      : {
          label: RANGES[DEFAULT_RANGE].label,
          rx: formatBytes(usage.data.rxBytes),
          tx: formatBytes(usage.data.txBytes),
          // Bar lengths in percent, with the bigger one full, so they compare at a glance.
          rxBar: barLength(usage.data.rxBytes, usage.data.txBytes),
          txBar: barLength(usage.data.txBytes, usage.data.rxBytes)
        },
    cliSessions,
    showClients: browsers.length > 0 || cliSessions.length > 0,
    showCliSessionCreator: seesAllCliSessions(workspace),
    scriptNonce: c.get('secureHeadersNonce'),
    screenshotCacheBust: Math.floor(Date.now() / 1000)
  });
};

// Session workspace dashboard; requireUser guarantees the workspace exists.
routes.get('/', requireUser, requireWorkspaceRole('User'), requirePolledWorkspace, async (c) =>
  c.html(await renderDashboard(c))
);
