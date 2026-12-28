import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { sign } = await import('../../auth/signing.js');
const { CSRF_TOKEN_TTL_MS } = await import('../../auth/csrf.js');
const { createSessionCookie, readSessionCookie } = await import('../../auth/session.js');
const { routes } = await import('./move.js');
const { routes: apiRoutes } = await import('../api/browsers.js');
const { onRecheckApiSessions } = await import('../api/sessions.js');
const { createApiKey } = await import('../../models/apikeys.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { ensurePersonalWorkspace, createWorkspace, createCollaborator } = await import('../../models/workspaces.js');
const {
  launchBrowserInstance,
  recordProvisionedBrowser,
  updateBrowserInstanceStatus,
  listBrowserInstancesByWorkspace
} = await import('../../models/browsers.js');

const setupApp = () => {
  const app = new Hono();
  app.route('/browsers', routes);
  app.route('/api/v1/browsers', apiRoutes);
  return app;
};

const CSRF_ID = 'a'.repeat(32);
const makeCsrfToken = () => {
  const expires = Date.now() + CSRF_TOKEN_TTL_MS;
  return `${expires}.${sign(`csrf.${CSRF_ID}.${expires}`)}`;
};

const makeUser = async (email = 'user@example.com') => {
  const created = await findOrCreateUser({ email });
  const personal = await ensurePersonalWorkspace({ userId: created.data.id, email, personalWorkspaceId: null });
  return {
    userId: created.data.id,
    publicId: created.data.publicId,
    email,
    personalWorkspaceId: personal.data.workspaceId
  };
};

const makeShared = async (user, { name = 'Acme Corp', role = 'Owner' } = {}) => {
  const workspace = await createWorkspace({ name, ownerId: user.userId });
  const workspaceId = workspace.data.workspaceId;
  await createCollaborator({ workspaceId, userId: user.userId, email: user.email, role, workspaceName: name });
  return workspaceId;
};

const makeBrowser = async ({ workspaceId, userId, status = 'running' }) => {
  const launched = await launchBrowserInstance({ workspaceId, userId, browserName: 'calm-otter' });
  const { browserInstanceId, publicId } = launched.data;
  if (status !== 'starting') {
    await recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId: 'Qabc12345', userId });
    await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: status });
  }
  return publicId;
};

const makeKey = async ({ workspaceId, userId }) =>
  (await createApiKey({ workspaceId, userId, name: 'test', expiration: '1d' })).data.apiKey;

const sessionCookie = (user, activeWorkspaceId) =>
  createSessionCookie({
    publicId: user.publicId,
    email: user.email,
    issuedAt: Date.now(),
    ...(activeWorkspaceId ? { activeWorkspaceId } : {})
  });

const getMove = (app, user, browserId, activeWorkspaceId) =>
  app.request(`/browsers/${browserId}/move`, {
    headers: { cookie: `session=${sessionCookie(user, activeWorkspaceId)}` }
  });

const postMove = (app, user, browserId, fields, { activeWorkspaceId, csrf = makeCsrfToken(), headers = {} } = {}) =>
  app.request(`/browsers/${browserId}/move`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'cookie': `session=${sessionCookie(user, activeWorkspaceId)}; csrf_id=${CSRF_ID}`,
      ...headers
    },
    body: new URLSearchParams({ csrf, workspace: String(user.personalWorkspaceId), ...fields }).toString()
  });

const apiGet = (app, path, apiKey) => app.request(path, { headers: { authorization: `Bearer ${apiKey}` } });

const rewrittenSession = (res) => {
  const setCookie = res.headers.get('set-cookie');
  return setCookie ? readSessionCookie(decodeURIComponent(setCookie.match(/^session=([^;]*)/)[1])) : null;
};

test('after a move, the personal API key gets 404 and the shared workspace key reaches the browser', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const browserId = await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const personalKey = await makeKey({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const sharedKey = await makeKey({ workspaceId: sharedId, userId: user.userId });
  const app = setupApp();
  assert.equal((await apiGet(app, `/api/v1/browsers/${browserId}`, personalKey)).status, 200);
  assert.equal((await apiGet(app, `/api/v1/browsers/${browserId}`, sharedKey)).status, 404);

  const res = await postMove(app, user, browserId, { target: sharedId });
  assert.equal(res.status, 303);

  assert.equal((await apiGet(app, `/api/v1/browsers/${browserId}`, personalKey)).status, 404);
  const reached = await apiGet(app, `/api/v1/browsers/${browserId}`, sharedKey);
  assert.equal(reached.status, 200);
  assert.equal((await reached.json()).status, 'running');
});

const browserIdsIn = async (workspaceId) =>
  (await listBrowserInstancesByWorkspace({ workspaceId })).data.map((browser) => browser.publicId);

const makePersonalBrowser = (user, status) =>
  makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId, status });

const moveButton = (body) =>
  body
    .match(/<button[^>]*id="move-button"[^>]*>([^<]*)<\/button>/)[1]
    .replace(/\s+/g, ' ')
    .trim();

test('GET /browsers/:browserId/move redirects unauthenticated visitors to /signin', async () => {
  const res = await setupApp().request('/browsers/Babc123/move');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin');
});

test('GET /browsers/:browserId/move answers 404 for a browser outside the workspace', async () => {
  const user = await makeUser();
  const stranger = await makeUser('stranger@example.com');
  const theirs = await makePersonalBrowser(stranger);
  assert.equal((await getMove(setupApp(), user, theirs)).status, 404);
});

test('with one shared workspace, the page names it and asks for no choice', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const browserId = await makePersonalBrowser(user);
  const res = await getMove(setupApp(), user, browserId);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Moving <strong>calm-otter<\/strong> to\s+<strong\s*>Acme Corp<\/strong/);
  assert.match(body, new RegExp(`<input type="hidden" name="target" value="${sharedId}"`));
  assert.doesNotMatch(body, /<select/);
  assert.match(body, /This cannot be undone/);
  assert.equal(moveButton(body), 'Move to Acme Corp');
});

test('with several shared workspaces, the page lists only those of the user and picks none', async () => {
  const user = await makeUser();
  await makeShared(user, { name: 'Acme Corp' });
  await makeShared(user, { name: 'Beta Team', role: 'User' });
  const stranger = await makeUser('stranger@example.com');
  await makeShared(stranger, { name: 'Not Mine' });
  const browserId = await makePersonalBrowser(user);
  const body = await (await getMove(setupApp(), user, browserId)).text();
  assert.match(body, /<option value="\d+">Acme Corp<\/option>/);
  assert.match(body, /<option value="\d+">Beta Team<\/option>/);
  assert.doesNotMatch(body, /Not Mine/);
  assert.doesNotMatch(body, /<option value="\d+" selected>/);
  assert.equal(moveButton(body), 'Move');
});

test('with no shared workspace, the move leads back to the browser', async () => {
  const user = await makeUser();
  const browserId = await makePersonalBrowser(user);
  const app = setupApp();
  for (const res of [await getMove(app, user, browserId), await postMove(app, user, browserId, {})]) {
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), `/browsers/${browserId}`);
    assert.equal(rewrittenSession(res), null);
  }
  assert.deepEqual(await browserIdsIn(user.personalWorkspaceId), [browserId]);
});

test('GET /browsers/:browserId/move sends a browser that cannot move back to its page', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const app = setupApp();
  const starting = await makePersonalBrowser(user, 'starting');
  const terminated = await makePersonalBrowser(user, 'terminated');
  const shared = await makeBrowser({ workspaceId: sharedId, userId: user.userId });
  for (const [browserId, activeWorkspaceId] of [[starting], [terminated], [shared, sharedId]]) {
    const res = await getMove(app, user, browserId, activeWorkspaceId);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), `/browsers/${browserId}`);
  }
});

test('POST moves only that browser, stays on it in the new workspace, and ends open sessions', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user, { role: 'User' });
  const browserId = await makePersonalBrowser(user);
  const kept = await makePersonalBrowser(user);
  let rechecks = 0;
  const stopListening = onRecheckApiSessions(() => {
    rechecks += 1;
  });
  let res;
  try {
    res = await postMove(setupApp(), user, browserId, { target: sharedId });
  } finally {
    stopListening();
  }
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), `/browsers/${browserId}?moved=1`);
  assert.equal(rewrittenSession(res).activeWorkspaceId, sharedId);
  assert.equal(rechecks, 1);
  assert.deepEqual(await browserIdsIn(sharedId), [browserId]);
  assert.deepEqual(await browserIdsIn(user.personalWorkspaceId), [kept]);
});

test('POST from htmx asks it to navigate, and still switches the workspace', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const browserId = await makePersonalBrowser(user);
  const res = await postMove(
    setupApp(),
    user,
    browserId,
    { target: sharedId },
    {
      headers: { 'HX-Request': 'true' }
    }
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('HX-Redirect'), `/browsers/${browserId}?moved=1`);
  assert.equal(rewrittenSession(res).activeWorkspaceId, sharedId);
});

test('POST without a target shows an error and moves nothing', async () => {
  const user = await makeUser();
  await makeShared(user);
  await makeShared(user, { name: 'Beta Team' });
  const browserId = await makePersonalBrowser(user);
  const res = await postMove(setupApp(), user, browserId, { target: '' });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Choose a shared workspace to move the browser to\./);
  assert.deepEqual(await browserIdsIn(user.personalWorkspaceId), [browserId]);
});

test('POST rejects a bad CSRF token and keeps the chosen workspace', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  await makeShared(user, { name: 'Beta Team' });
  const browserId = await makePersonalBrowser(user);
  const res = await postMove(setupApp(), user, browserId, { target: sharedId }, { csrf: 'bogus' });
  assert.equal(res.status, 403);
  const body = await res.text();
  assert.match(body, new RegExp(`<option value="${sharedId}" selected>Acme Corp</option>`));
  assert.equal(moveButton(body), 'Move to Acme Corp');
  assert.deepEqual(await browserIdsIn(user.personalWorkspaceId), [browserId]);
});

test('POST rejects a form shown for another workspace', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const browserId = await makePersonalBrowser(user);
  const res = await postMove(setupApp(), user, browserId, { target: sharedId }, { activeWorkspaceId: sharedId });
  assert.equal(res.status, 409);
  assert.deepEqual(await browserIdsIn(user.personalWorkspaceId), [browserId]);
});

test('POST refuses a workspace the user does not belong to', async () => {
  const user = await makeUser();
  await makeShared(user);
  const stranger = await makeUser('stranger@example.com');
  const theirs = await makeShared(stranger, { name: 'Not Mine' });
  const browserId = await makePersonalBrowser(user);
  const res = await postMove(setupApp(), user, browserId, { target: theirs });
  assert.equal(res.status, 403);
  assert.deepEqual(await browserIdsIn(theirs), []);
});

test('POST refuses a personal workspace as the target', async () => {
  const user = await makeUser();
  const other = await makeUser('other@example.com');
  await createCollaborator({
    workspaceId: other.personalWorkspaceId,
    userId: user.userId,
    email: user.email,
    role: 'User',
    workspaceName: 'Personal'
  });
  const browserId = await makePersonalBrowser(user);
  const res = await postMove(setupApp(), user, browserId, { target: other.personalWorkspaceId });
  assert.equal(res.status, 403);
  assert.deepEqual(await browserIdsIn(user.personalWorkspaceId), [browserId]);
});

test('POST for a starting browser is refused', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const browserId = await makePersonalBrowser(user, 'starting');
  const res = await postMove(setupApp(), user, browserId, { target: sharedId });
  assert.equal(res.status, 409);
  assert.match(await res.text(), /This browser is starting, so it cannot be moved\./);
  assert.deepEqual(await browserIdsIn(sharedId), []);
  assert.equal(rewrittenSession(res), null);
});
