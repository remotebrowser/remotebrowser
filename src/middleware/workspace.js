import { getCollaborator, listCollaboratorsByUser } from '../models/workspaces.js';
import { setActiveWorkspace } from '../auth/session.js';
import { formString } from '../form.js';
import { renderErrorPage } from '../error-page.js';

const ROLE_RANK = { User: 1, Admin: 2, Owner: 3 };

// Breadcrumb name for the workspace, clearer than bare "Personal".
const PERSONAL_WORKSPACE_LABEL = 'Personal workspace';

const hasRole = (role, minRole) => Boolean(ROLE_RANK[role]) && ROLE_RANK[role] >= ROLE_RANK[minRole];

const hasAdminRole = (role) => hasRole(role, 'Admin');

// Only the browser's creator may terminate, suspend, or resume it. Admin and
// Owner are exempt.
const canTerminateBrowser = (browser, workspace, user) =>
  hasAdminRole(workspace.role) || browser.creatorUserId === user.id;

// Admins and Owners manage every key in the workspace, e.g. to revoke one that
// leaked; anyone else only their own.
const canManageApiKey = (apiKey, workspace, user) => hasAdminRole(workspace.role) || apiKey.creatorUserId === user.id;

// The same rule for CLI sessions, which also act for their creator.
const canManageCliSession = canManageApiKey;

// Also used by the CDP relay, which has no Hono context.
const activeWorkspaceFor = async (user) => {
  // The session's choice, else the workspace every user has, so a session that
  // never switched still resolves to something.
  const workspaceId = user.activeWorkspaceId || user.personalWorkspaceId;
  // It can only name an owned personal workspace, so it proves Owner rank.
  if (workspaceId === user.personalWorkspaceId) {
    return { id: workspaceId, role: 'Owner', isPersonal: true, name: PERSONAL_WORKSPACE_LABEL };
  }
  const collaborator = await getCollaborator({ workspaceId, userId: user.id });
  if (collaborator.error || !collaborator.data) {
    return null;
  }
  return { id: workspaceId, role: collaborator.data.role, isPersonal: false, name: collaborator.data.workspaceName };
};

const loadActiveWorkspace = (c) => activeWorkspaceFor(c.get('user'));

// All collaborator workspaces, personal first; a read error empties the menu.
const loadWorkspaceSwitcherItems = async (c) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const collaborators = await listCollaboratorsByUser({ userId: user.id });
  if (collaborators.error) {
    return [];
  }
  const toItem = (collaborator) => ({
    id: collaborator.workspaceId,
    name: collaborator.workspaceId === user.personalWorkspaceId ? PERSONAL_WORKSPACE_LABEL : collaborator.workspaceName,
    isActive: collaborator.workspaceId === workspace.id
  });
  const personal = collaborators.data.filter((collaborator) => collaborator.workspaceId === user.personalWorkspaceId);
  const shared = collaborators.data.filter((collaborator) => collaborator.workspaceId !== user.personalWorkspaceId);
  return [...personal, ...shared].map(toItem);
};

const requireWorkspaceRole = (minRole) => async (c, next) => {
  const workspace = await loadActiveWorkspace(c);
  if (!workspace) {
    // The session named a workspace the caller left; drop it and land on /.
    setActiveWorkspace(c, null);
    return c.redirect('/', 303);
  }
  if (!hasRole(workspace.role, minRole)) {
    const who = minRole === 'Owner' ? 'the Owner' : 'an Admin or the Owner';
    return renderErrorPage(c, 403, { message: `Only ${who} of this workspace can open this page.` });
  }
  c.set('workspace', workspace);
  await next();
};

// A personal workspace forbids these writes, so redirect rather than 403.
const requireSharedWorkspace = async (c, next) => {
  const workspace = c.get('workspace');
  if (workspace.isPersonal) {
    return c.redirect('/', 303);
  }
  await next();
};

const requirePersonalWorkspace = async (c, next) => {
  if (!c.get('workspace').isPersonal) {
    return c.redirect('/browsers', 303);
  }
  await next();
};

// Forms embed their rendered workspace, so a switch can't reroute the write.
const requireSubmittedWorkspace = async (c, next) => {
  const body = await c.req.parseBody();
  if (Number(formString(body.workspace)) !== c.get('workspace').id) {
    return renderErrorPage(c, 409);
  }
  await next();
};

const requirePolledWorkspace = async (c, next) => {
  const shown = c.req.header('X-Workspace-Id');
  if (c.req.header('HX-Request') === 'true' && shown !== String(c.get('workspace').id)) {
    c.header('HX-Refresh', 'true');
    return c.body(null, 409);
  }
  await next();
};

const buildBreadcrumbs = (pageLabel) => (pageLabel ? [{ label: pageLabel, href: null }] : []);

const buildBrowsersBreadcrumbs = (pageLabel) => [
  { label: 'Browsers', href: '/browsers' },
  { label: pageLabel, href: null }
];

const buildCollaboratorsBreadcrumbs = (pageLabel) => [
  { label: 'Collaborators', href: '/workspace' },
  { label: pageLabel, href: null }
];

const buildApiKeysBreadcrumbs = (pageLabel) => [
  { label: 'API keys', href: '/api-keys' },
  { label: pageLabel, href: null }
];

const buildBrowserPagesBreadcrumbs = (browserInstanceId, browserName) => [
  { label: 'Browsers', href: '/browsers' },
  { label: browserName, href: `/browsers/${browserInstanceId}` },
  { label: 'Pages', href: null }
];

const buildBrowserUsageBreadcrumbs = (browserInstanceId, browserName) => [
  { label: 'Browsers', href: '/browsers' },
  { label: browserName, href: `/browsers/${browserInstanceId}` },
  { label: 'Network usage', href: null }
];

const buildBrowserPageBreadcrumbs = (browserInstanceId, browserName, pageId) => [
  { label: 'Browsers', href: '/browsers' },
  { label: browserName, href: `/browsers/${browserInstanceId}` },
  { label: 'Pages', href: `/browsers/${browserInstanceId}/pages` },
  { label: pageId, href: null }
];

export {
  ROLE_RANK,
  hasRole,
  hasAdminRole,
  canTerminateBrowser,
  canManageApiKey,
  canManageCliSession,
  activeWorkspaceFor,
  loadActiveWorkspace,
  loadWorkspaceSwitcherItems,
  requireWorkspaceRole,
  requireSharedWorkspace,
  requirePersonalWorkspace,
  requireSubmittedWorkspace,
  requirePolledWorkspace,
  buildBreadcrumbs,
  buildBrowsersBreadcrumbs,
  buildCollaboratorsBreadcrumbs,
  buildApiKeysBreadcrumbs,
  buildBrowserPagesBreadcrumbs,
  buildBrowserUsageBreadcrumbs,
  buildBrowserPageBreadcrumbs
};
