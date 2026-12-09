import { Hono } from 'hono';
import { eta } from '../../render.js';
import { createCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  buildBrowsersBreadcrumbs,
  loadWorkspaceSwitcherItems
} from '../../middleware/workspace.js';
import { listBrowserInstancesByWorkspace } from '../../models/browsers.js';
import { STATUS_FILTERS, readStatusFilter, matchesStatusFilter, statusFilterQuery } from './status-filter.js';

export const routes = new Hono();

// A running browser shows its first page; a starting one, its VM screen, black
// until it can be read; a suspended one, a picture saved before it was
// suspended.
const THUMBNAIL_STATUSES = new Set(['starting', 'running', 'suspended']);

const summarizeBrowserInstance = (instance, cacheBust) => ({
  publicId: instance.publicId,
  browserName: instance.browserName,
  status: instance.status,
  thumbnailUrl: `/browsers/${instance.publicId}/view?${
    instance.status === 'suspended' ? `suspended=${instance.previewVersion}` : `t=${cacheBust}`
  }`,
  hasThumbnail:
    THUMBNAIL_STATUSES.has(instance.status) && (instance.status === 'starting' || Boolean(instance.internalBrowserId))
});

const renderGrid = async (c) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const listResult = await listBrowserInstancesByWorkspace({
    workspaceId: workspace.id,
    personalWorkspaceRepair: workspace.isPersonal ? { userId: user.id, email: user.email } : null
  });
  const instances = listResult.error ? [] : listResult.data;
  const statusFilter = readStatusFilter(c);
  const screenshotCacheBust = Math.floor(Date.now() / 1000);
  return eta.render('browsers/grid', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    breadcrumbs: buildBrowsersBreadcrumbs(workspace, 'Grid'),
    statusFilter,
    statusFilters: STATUS_FILTERS,
    statusQuery: statusFilterQuery(statusFilter),
    view: 'grid',
    deferScreenshots: c.req.header('HX-Request') === 'true',
    browsers: instances
      .filter((instance) => matchesStatusFilter(statusFilter, instance.status))
      .map((instance) => summarizeBrowserInstance(instance, screenshotCacheBust)),
    // Set by secureHeaders first; the inline script reads it back for CSP.
    scriptNonce: c.get('secureHeadersNonce')
  });
};

routes.get('/grid', requireUser, requireWorkspaceRole('User'), async (c) => c.html(await renderGrid(c)));
