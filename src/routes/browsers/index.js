import { Hono } from 'hono';
import { eta } from '../../render.js';
import { createCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import { requireWorkspaceRole, buildBreadcrumbs, loadWorkspaceSwitcherItems } from '../../middleware/workspace.js';
import { listBrowserInstancesByWorkspace, canMoveBrowsers } from '../../models/browsers.js';
import { renderErrorPage } from '../../error-page.js';
import { readFilters, filterControls } from '../../filters.js';
import {
  STATUS_FILTERS,
  readStatusFilter,
  matchesStatusFilter,
  statusFilterQuery,
  filterClearLinks,
  setHistoryHeader
} from './status-filter.js';

export const routes = new Hono();

const summarizeBrowserInstance = (instance) => ({
  browserInstanceId: instance.browserInstanceId,
  publicId: instance.publicId,
  browserName: instance.browserName,
  status: instance.status,
  tags: instance.tags
});

const readMovedCount = (c, workspace) => {
  const moved = c.req.query('moved') ?? '';
  return !workspace.isPersonal && /^[1-9][0-9]{0,6}$/.test(moved) ? Number(moved) : 0;
};

const renderBrowsers = async (c, filters) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const repair = workspace.isPersonal ? { userId: user.id, email: user.email } : null;
  const listResult = await listBrowserInstancesByWorkspace({
    workspaceId: workspace.id,
    personalWorkspaceRepair: repair,
    filters
  });
  const instances = listResult.error ? [] : listResult.data;
  const movable =
    Object.keys(filters).length === 0
      ? instances
      : ((await listBrowserInstancesByWorkspace({ workspaceId: workspace.id, personalWorkspaceRepair: repair })).data ??
        []);
  const statusFilter = readStatusFilter(c);
  const browsers = instances
    .filter((instance) => matchesStatusFilter(statusFilter, instance.status))
    .map(summarizeBrowserInstance);
  return eta.render('browsers/index', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    breadcrumbs: buildBreadcrumbs(workspace, 'Browsers'),
    browsers,
    statusFilter,
    statusFilters: STATUS_FILTERS,
    statusQuery: statusFilterQuery(statusFilter),
    listQuery: statusFilterQuery(statusFilter, filters),
    gridFilterQuery: statusFilterQuery(statusFilter, filters),
    filterControls: filterControls(filters),
    filterClear: filterClearLinks('/browsers', statusFilter, filters),
    filtersActive: Object.keys(filters).length > 0,
    view: 'list',
    canMove: canMoveBrowsers(workspace, movable),
    moved: readMovedCount(c, workspace),
    // Set by secureHeaders first; the inline script reads it back for CSP.
    scriptNonce: c.get('secureHeadersNonce')
  });
};

routes.get('/', requireUser, requireWorkspaceRole('User'), async (c) => {
  const read = readFilters(c.req.queries());
  if (read.error) return renderErrorPage(c, 400, { title: 'Invalid filter', message: read.error.message });
  setHistoryHeader(c, `/browsers${statusFilterQuery(readStatusFilter(c), read.data)}`);
  return c.html(await renderBrowsers(c, read.data));
});
