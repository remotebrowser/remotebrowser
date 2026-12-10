import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../../render.js';
import { createCsrfToken, verifyCsrfToken } from '../../auth/csrf.js';
import { setActiveWorkspace } from '../../auth/session.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  hasRole,
  buildBrowsersBreadcrumbs,
  loadWorkspaceSwitcherItems
} from '../../middleware/workspace.js';
import { listCollaboratorsByUser, getCollaborator } from '../../models/workspaces.js';
import { listBrowserInstancesByWorkspace, moveBrowserInstances, isMovableBrowser } from '../../models/browsers.js';
import { browserMonitors } from '../../browser.js';
import { recheckApiSessions } from '../api/sessions.js';
import { formString } from '../../form.js';

export const routes = new Hono();

// Personal is a private sandbox for good, so browsers only ever leave it.
const requirePersonalWorkspace = async (c, next) => {
  if (!c.get('workspace').isPersonal) {
    return c.redirect('/browsers', 303);
  }
  await next();
};

// The user needs the User role in the target to use the moved browsers.
const loadTargets = async (user) => {
  const listed = await listCollaboratorsByUser({ userId: user.id });
  if (listed.error) return [];
  return listed.data
    .filter((seat) => seat.workspaceId !== user.personalWorkspaceId && hasRole(seat.role, 'User'))
    .map((seat) => ({ id: seat.workspaceId, name: seat.workspaceName }));
};

// Ids ride in the form body, and 16 KB holds about this many.
const MAX_PICKED = 500;
const TOO_MANY = `That is too many to pick one at a time (the limit is ${MAX_PICKED}). Search by name, then use Select all matching.`;

const nameMatches = (q) => (browser) => browser.browserName.toLowerCase().includes(q.toLowerCase());

const countByStatus = (browsers) => {
  const counts = new Map();
  for (const { status } of browsers) counts.set(status, (counts.get(status) ?? 0) + 1);
  return [...counts]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([status, count]) => `${count} ${status}`)
    .join(' · ');
};

const describeStays = (browsers) => {
  const terminated = browsers.filter((browser) => browser.status === 'terminated').length;
  const starting = browsers.filter((browser) => browser.status === 'starting').length;
  const lines = [];
  if (terminated) {
    lines.push(`${terminated} terminated ${terminated === 1 ? 'browser stays' : 'browsers stay'} in Personal.`);
  }
  if (starting) {
    lines.push(
      starting === 1
        ? '1 browser is still starting and can be moved once it runs.'
        : `${starting} browsers are still starting and can be moved once they run.`
    );
  }
  return lines.join(' ');
};

const loadPersonalBrowsers = async (c) => {
  const user = c.get('user');
  const listed = await listBrowserInstancesByWorkspace({
    workspaceId: c.get('workspace').id,
    personalWorkspaceRepair: { userId: user.id, email: user.email }
  });
  return listed.error ? [] : listed.data;
};

const renderMove = async (c, data = {}) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const all = await loadPersonalBrowsers(c);
  const movable = all.filter(isMovableBrowser);
  const targets = await loadTargets(user);
  const asked = Number(c.req.query('target'));
  const q = data.q ?? (c.req.query('q') ?? '').trim();
  const searched = data.searched ?? c.req.query('q') !== undefined;
  return eta.render('browsers/move', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    breadcrumbs: buildBrowsersBreadcrumbs(workspace, 'Move'),
    total: movable.length,
    statusSummary: countByStatus(movable),
    stays: describeStays(all),
    browsers: movable
      .filter(nameMatches(q))
      .map(({ publicId, browserName, status }) => ({ publicId, browserName, status })),
    targets,
    error: null,
    // With one choice, an empty pick would only lead to an error.
    target: targets.some((t) => t.id === asked) ? asked : targets.length === 1 ? targets[0].id : null,
    q,
    scope: searched ? 'selected' : 'all',
    matching: searched,
    selected: [],
    maxPicked: MAX_PICKED,
    tooMany: TOO_MANY,
    scriptNonce: c.get('secureHeadersNonce'),
    ...data
  });
};

routes.get('/move', requireUser, requireWorkspaceRole('User'), requirePersonalWorkspace, async (c) =>
  c.html(await renderMove(c))
);

routes.post('/move', requireUser, requireWorkspaceRole('User'), requirePersonalWorkspace, async (c) => {
  const body = await c.req.parseBody({ all: true });
  const target = Number(formString(body.target));
  const scope = formString(body.scope) === 'all' ? 'all' : 'selected';
  const matching = scope === 'selected' && formString(body.matching) === '1';
  const q = formString(body.q).trim();
  const selected = [body.browsers ?? []].flat().map(formString).filter(Boolean);
  const fail = async (status, error) =>
    c.html(
      await renderMove(c, { error, target: target || null, scope, matching, q, searched: Boolean(q), selected }),
      status
    );
  if (!verifyCsrfToken(c, formString(body.csrf))) {
    return fail(403, 'Your session expired. Please try again.');
  }
  if (!Number.isSafeInteger(target) || target <= 0) {
    return fail(400, 'Choose a shared workspace to move the browsers to.');
  }
  if (scope === 'selected' && !matching && selected.length === 0) {
    return fail(400, 'Choose the browsers to move.');
  }
  if (scope === 'selected' && !matching && selected.length > MAX_PICKED) {
    return fail(400, TOO_MANY);
  }
  const user = c.get('user');
  const seat = await getCollaborator({ workspaceId: target, userId: user.id });
  if (seat.error || !seat.data || !hasRole(seat.data.role, 'User')) {
    return fail(403, 'You can only move browsers to a shared workspace you belong to.');
  }
  const moved = await moveBrowserInstances({
    fromWorkspaceId: user.personalWorkspaceId,
    toWorkspaceId: target,
    publicIds: matching
      ? (await loadPersonalBrowsers(c)).filter(nameMatches(q)).map((browser) => browser.publicId)
      : selected,
    all: scope === 'all'
  });
  if (moved.error === 'NOT_SHARED_TARGET') {
    return fail(403, 'You can only move browsers to a shared workspace you belong to.');
  }
  if (moved.error) {
    consola.error('moveBrowserInstances failed:', moved.error);
    return fail(400, 'Unable to move the browsers. Please try again.');
  }
  if (moved.data.moved.length === 0) {
    return fail(400, 'There are no browsers to move.');
  }
  browserMonitors.moveBrowserMonitors({
    internalBrowserIds: moved.data.moved.map((browser) => browser.internalBrowserId).filter(Boolean),
    workspaceId: target
  });
  // Personal keys and handles no longer reach these browsers; end what they opened.
  recheckApiSessions();
  consola.info('MOVE_BROWSERS', {
    'event.domain': 'workspace',
    'user.id': user.id,
    'workspace.id': target,
    'browser.count': moved.data.moved.length
  });
  setActiveWorkspace(c, target);
  return c.redirect(`/browsers?moved=${moved.data.moved.length}`, 303);
});
