import { Hono } from 'hono';
import { eta } from '../../render.js';
import { createCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  buildBrowsersBreadcrumbs,
  loadWorkspaceSwitcherItems
} from '../../middleware/workspace.js';
import { listBrowserInstancesPage } from '../../models/browsers.js';
import { STATUS_FILTERS, readStatusFilter, statusFilterQuery } from './status-filter.js';

export const routes = new Hono();

export const GRID_PAGE_SIZE = 50;

const readCursor = (c, name) => {
  const value = c.req.query(name);
  return /^[1-9][0-9]{0,17}$/.test(value ?? '') ? value : null;
};

const gridQuery = (statusFilter, cursor) => {
  const query = new URLSearchParams({
    ...(statusFilter === 'active' ? {} : { status: statusFilter }),
    ...cursor
  }).toString();
  return query ? `?${query}` : '';
};

// A running browser shows its first page; a starting one, its VM screen, black
// until it can be read; a suspended one, a picture saved before it was
// suspended.
const THUMBNAIL_STATUSES = new Set(['starting', 'running', 'suspended']);

const summarizeBrowserInstance = (instance) => ({
  publicId: instance.publicId,
  browserName: instance.browserName,
  status: instance.status,
  hasThumbnail:
    THUMBNAIL_STATUSES.has(instance.status) && (instance.status === 'starting' || Boolean(instance.internalBrowserId))
});

const renderGrid = async (c) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const statusFilter = readStatusFilter(c);
  let afterId = readCursor(c, 'after');
  const beforeId = afterId ? null : readCursor(c, 'before');
  const loadPage = async (cursor) => {
    const listResult = await listBrowserInstancesPage({
      workspaceId: workspace.id,
      statusFilter,
      ...cursor,
      limit: GRID_PAGE_SIZE,
      personalWorkspaceRepair: workspace.isPersonal ? { userId: user.id, email: user.email } : null
    });
    return listResult.error ? { instances: [], hasNewer: false, hasOlder: false } : listResult.data;
  };
  let page = await loadPage({ afterId, beforeId });
  if (afterId && page.instances.length === 0) {
    afterId = null;
    page = await loadPage({});
  }
  const first = page.instances[0];
  const last = page.instances[page.instances.length - 1];
  return eta.render('browsers/grid', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    breadcrumbs: buildBrowsersBreadcrumbs(workspace, 'Grid'),
    statusFilter,
    statusFilters: STATUS_FILTERS,
    statusQuery: statusFilterQuery(statusFilter),
    pageQuery: gridQuery(statusFilter, afterId ? { after: afterId } : beforeId ? { before: beforeId } : {}),
    newerQuery: page.hasNewer ? gridQuery(statusFilter, first ? { after: first.browserInstanceId } : {}) : null,
    olderQuery: page.hasOlder && last ? gridQuery(statusFilter, { before: last.browserInstanceId }) : null,
    view: 'grid',
    browsers: page.instances.map(summarizeBrowserInstance),
    // Set by secureHeaders first; the inline script reads it back for CSP.
    scriptNonce: c.get('secureHeadersNonce'),
    // A new value every poll so the browser reloads the thumbnail.
    screenshotCacheBust: Math.floor(Date.now() / 1000)
  });
};

routes.get('/grid', requireUser, requireWorkspaceRole('User'), async (c) => c.html(await renderGrid(c)));
