import { Hono } from 'hono';
import { eta } from '../../render.js';
import { createCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  requirePolledWorkspace,
  buildBreadcrumbs,
  loadWorkspaceSwitcherItems
} from '../../middleware/workspace.js';
import { listBrowserInstancesByWorkspace, listFilterTags, canMoveBrowsers } from '../../models/browsers.js';
import {
  STATUS_FILTERS,
  readBrowserFilters,
  refuseFilter,
  matchesStatusFilter,
  statusFilterQuery,
  filterField,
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

const renderBrowsers = async (c, statusFilter, filters) => {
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
  const browsers = instances
    .filter((instance) => matchesStatusFilter(statusFilter, instance.status))
    .map(summarizeBrowserInstance);
  return eta.render('browsers/index', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    breadcrumbs: buildBreadcrumbs('Browsers'),
    browsers,
    statusFilter,
    statusFilters: STATUS_FILTERS,
    statusQuery: statusFilterQuery(statusFilter),
    listQuery: statusFilterQuery(statusFilter, filters),
    gridFilterQuery: statusFilterQuery(statusFilter, filters),
    filterField: filterField('/browsers', statusFilter, filters),
    filtersActive: Object.keys(filters).length > 0,
    view: 'list',
    canMove: canMoveBrowsers(workspace, movable),
    moved: readMovedCount(c, workspace),
    // Set by secureHeaders first; the inline script reads it back for CSP.
    scriptNonce: c.get('secureHeadersNonce')
  });
};

routes.get('/filter-suggestions', requireUser, requireWorkspaceRole('User'), async (c) => {
  const q = c.req.query('q') ?? '';
  const workspaceId = c.get('workspace').id;
  if (!/^[A-Za-z0-9_.:-]{1,40}$/.test(q) || c.req.query('w') !== String(workspaceId)) return c.json([]);
  return c.json(await listFilterTags({ workspaceId, prefix: q.toLowerCase() }));
});

routes.get('/', requireUser, requireWorkspaceRole('User'), requirePolledWorkspace, async (c) => {
  const read = readBrowserFilters(c.req.queries());
  if (read.error) return refuseFilter(c, read.error);
  const url = `/browsers${statusFilterQuery(read.status, read.filters)}`;
  if (read.changed && !c.req.header('HX-Request')) return c.redirect(url, 303);
  setHistoryHeader(c, url);
  return c.html(await renderBrowsers(c, read.status, read.filters));
});
