import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { sign } = await import('../../auth/signing.js');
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
const { closeDatabase } = await import('../../db/database.js');

test.afterEach(async () => closeDatabase());

const setupApp = () => {
  const app = new Hono();
  app.route('/browsers', routes);
  app.route('/api/v1/browsers', apiRoutes);
  return app;
};

// Same TTL as csrf.js.
const CSRF_TTL_MS = 15 * 60 * 1000;
const CSRF_ID = 'a'.repeat(32);
const makeCsrfToken = () => {
  const expires = Date.now() + CSRF_TTL_MS;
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

const getMove = (app, user, activeWorkspaceId) =>
  app.request('/browsers/move', { headers: { cookie: `session=${sessionCookie(user, activeWorkspaceId)}` } });

const postMove = (app, user, fields, { activeWorkspaceId, csrf = makeCsrfToken() } = {}) => {
  const body = new URLSearchParams({ csrf });
  for (const [key, value] of Object.entries(fields)) {
    for (const item of [value].flat()) body.append(key, String(item));
  }
  return app.request('/browsers/move', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'cookie': `session=${sessionCookie(user, activeWorkspaceId)}; csrf_id=${CSRF_ID}`
    },
    body: body.toString()
  });
};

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

  const res = await postMove(app, user, { target: sharedId, browsers: browserId });
  assert.equal(res.status, 303);

  assert.equal((await apiGet(app, `/api/v1/browsers/${browserId}`, personalKey)).status, 404);
  const reached = await apiGet(app, `/api/v1/browsers/${browserId}`, sharedKey);
  assert.equal(reached.status, 200);
  assert.equal((await reached.json()).status, 'running');
});

test('GET /browsers/move redirects unauthenticated visitors to /signin', async () => {
  const res = await setupApp().request('/browsers/move');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin');
});

test('GET /browsers/move lists the personal browsers and only the shared workspaces the user belongs to', async () => {
  const user = await makeUser();
  await makeShared(user, { name: 'Acme Corp' });
  await makeShared(user, { name: 'Beta Team', role: 'User' });
  const stranger = await makeUser('stranger@example.com');
  await makeShared(stranger, { name: 'Not Mine' });
  const browserId = await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const res = await getMove(setupApp(), user);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Acme Corp/);
  assert.match(body, /Beta Team/);
  assert.doesNotMatch(body, /Not Mine/);
  assert.match(body, new RegExp(`value="${browserId}"`));
  for (const stops of ['your personal API keys', 'your CLI logins', 'browser links', 'open connections']) {
    assert.match(body, new RegExp(`<li>${stops}`));
  }
  assert.match(textOf(body), /switch your project to an API key of the shared workspace\./);
  assert.doesNotMatch(body, /Create a shared workspace/);
});

test('GET /browsers/move leads with creating a shared workspace, which comes back here', async () => {
  const user = await makeUser();
  await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const res = await getMove(setupApp(), user);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /You need a shared workspace first/);
  assert.match(
    body,
    /<a href="\/workspaces\/create\?next=\/browsers\/move" class="btn-primary">Create a shared workspace<\/a>/
  );
  assert.doesNotMatch(body, /name="target"/);
  assert.doesNotMatch(body, /This cannot be undone/);
});

test('GET /browsers/move sends a shared workspace back to its browser list', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const res = await getMove(setupApp(), user, sharedId);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/browsers');
});

test('POST /browsers/move without a target shows an error and moves nothing', async () => {
  const user = await makeUser();
  await makeShared(user);
  const browserId = await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const res = await postMove(setupApp(), user, { browsers: browserId });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Choose a shared workspace/);
  const left = await listBrowserInstancesByWorkspace({ workspaceId: user.personalWorkspaceId });
  assert.equal(left.data.length, 1);
});

test('POST /browsers/move rejects a bad CSRF token', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const browserId = await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const res = await postMove(setupApp(), user, { target: sharedId, browsers: browserId }, { csrf: 'bogus' });
  assert.equal(res.status, 403);
  const left = await listBrowserInstancesByWorkspace({ workspaceId: user.personalWorkspaceId });
  assert.equal(left.data.length, 1);
});

test('POST /browsers/move refuses a workspace the user does not belong to', async () => {
  const user = await makeUser();
  const stranger = await makeUser('stranger@example.com');
  const theirs = await makeShared(stranger, { name: 'Not Mine' });
  const browserId = await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const res = await postMove(setupApp(), user, { target: theirs, browsers: browserId });
  assert.equal(res.status, 403);
  const theirBrowsers = await listBrowserInstancesByWorkspace({ workspaceId: theirs });
  assert.equal(theirBrowsers.data.length, 0);
});

test('POST /browsers/move refuses a personal workspace as the target', async () => {
  const user = await makeUser();
  const other = await makeUser('other@example.com');
  // Not possible through the app, but the target check must not trust that.
  await createCollaborator({
    workspaceId: other.personalWorkspaceId,
    userId: user.userId,
    email: user.email,
    role: 'User',
    workspaceName: 'Personal'
  });
  const browserId = await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const res = await postMove(setupApp(), user, { target: other.personalWorkspaceId, browsers: browserId });
  assert.equal(res.status, 403);
  const left = await listBrowserInstancesByWorkspace({ workspaceId: user.personalWorkspaceId });
  assert.equal(left.data.length, 1);
});

test('POST /browsers/move moves the selected browsers only, lands on the target, and ends open sessions', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const first = await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const second = await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const kept = await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  let rechecks = 0;
  const stopListening = onRecheckApiSessions(() => {
    rechecks += 1;
  });
  /** @type {Response} */
  let res;
  try {
    res = await postMove(setupApp(), user, { target: sharedId, browsers: [first, second] });
  } finally {
    stopListening();
  }
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/browsers?moved=2');
  assert.equal(rewrittenSession(res).activeWorkspaceId, sharedId);
  assert.equal(rechecks, 1);
  const moved = (await listBrowserInstancesByWorkspace({ workspaceId: sharedId })).data.map((b) => b.publicId);
  assert.deepEqual(moved.sort(), [first, second].sort());
  const left = (await listBrowserInstancesByWorkspace({ workspaceId: user.personalWorkspaceId })).data;
  assert.deepEqual(
    left.map((b) => b.publicId),
    [kept]
  );
});

test('POST /browsers/move with scope=all moves every personal browser', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user, { role: 'User' });
  for (let i = 0; i < 3; i += 1) {
    await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  }
  const res = await postMove(setupApp(), user, { target: sharedId, scope: 'all' });
  assert.equal(res.status, 303);
  assert.equal((await listBrowserInstancesByWorkspace({ workspaceId: sharedId })).data.length, 3);
  assert.equal((await listBrowserInstancesByWorkspace({ workspaceId: user.personalWorkspaceId })).data.length, 0);
});

test('POST /browsers/move with no browsers selected shows an error', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const res = await postMove(setupApp(), user, { target: sharedId });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Choose the browsers to move/);
});

const textOf = (body) => body.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');

const moveButton = (body) =>
  body
    .match(/<button[^>]*id="move-button"[^>]*>([^<]*)<\/button>/)[1]
    .replace(/\s+/g, ' ')
    .trim();

test('GET /browsers/move preselects the only shared workspace and names it on the button', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  for (let i = 0; i < 3; i += 1) {
    await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  }
  const body = await (await getMove(setupApp(), user)).text();
  assert.match(body, new RegExp(`<option value="${sharedId}" selected>Acme Corp</option>`));
  assert.equal(moveButton(body), 'Move 3 browsers to Acme Corp');
});

test('GET /browsers/move preselects nothing when there are several shared workspaces', async () => {
  const user = await makeUser();
  await makeShared(user, { name: 'Acme Corp' });
  await makeShared(user, { name: 'Beta Team' });
  await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const body = await (await getMove(setupApp(), user)).text();
  assert.doesNotMatch(body, /<option value="\d+" selected>/);
  assert.equal(moveButton(body), 'Move 1 browser');
});

test('GET /browsers/move styles the target like the other workspace pickers', async () => {
  const user = await makeUser();
  await makeShared(user);
  await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const body = await (await getMove(setupApp(), user)).text();
  assert.match(body, /<select id="target" name="target" class="cli-login-select"/);
});

test('GET /browsers/move keeps the browser list under its own choice, so it is hidden while all are moved', async () => {
  const user = await makeUser();
  await makeShared(user);
  await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const body = await (await getMove(setupApp(), user)).text();
  assert.match(body, /Choose browsers<\/span>/);
  assert.match(body, /class="move-browser-list"[\s\S]*name="browsers"/);
});

test('GET /browsers/move warns that the move cannot be undone, right above the button', async () => {
  const user = await makeUser();
  await makeShared(user);
  await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const body = await (await getMove(setupApp(), user)).text();
  const warning = body.indexOf('This cannot be undone');
  assert.ok(warning > body.indexOf('name="target"'), 'the warning comes after the choices');
  assert.ok(warning < body.indexOf('id="move-button"'), 'the warning comes before the button');
  assert.match(body, /class="move-warning"[\s\S]*<li>your personal API keys/);
});

test('GET /browsers/move with nothing to move says so and shows no form', async () => {
  const user = await makeUser();
  await makeShared(user);
  await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId, status: 'starting' });
  const body = await (await getMove(setupApp(), user)).text();
  assert.match(body, /There are no browsers to move\./);
  assert.doesNotMatch(body, /name="target"/);
});

test('POST /browsers/move with nothing to move shows an error and stays in the personal workspace', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const res = await postMove(setupApp(), user, { target: sharedId, scope: 'all' });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /There are no browsers to move\./);
  assert.equal(rewrittenSession(res), null);
});

const getMoveAt = (app, user, path) => app.request(path, { headers: { cookie: `session=${sessionCookie(user)}` } });

const makeNamed = async (user, browserName, status = 'running') => {
  const launched = await launchBrowserInstance({
    workspaceId: user.personalWorkspaceId,
    userId: user.userId,
    browserName
  });
  const { browserInstanceId, publicId } = launched.data;
  if (status !== 'starting') {
    const workspaceId = user.personalWorkspaceId;
    await recordProvisionedBrowser({
      workspaceId,
      browserInstanceId,
      internalBrowserId: 'Qabc12345',
      userId: user.userId
    });
    await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: status });
  }
  return publicId;
};

test('GET /browsers/move counts only movable browsers and says in one line which stay', async () => {
  const user = await makeUser();
  await makeShared(user);
  await makeNamed(user, 'run-a');
  await makeNamed(user, 'run-b');
  await makeNamed(user, 'nap-a', 'suspended');
  const ended = await makeNamed(user, 'gone-a', 'terminated');
  await makeNamed(user, 'gone-b', 'terminated');
  await makeNamed(user, 'new-a', 'starting');
  const body = await (await getMove(setupApp(), user)).text();
  assert.match(body, /All 3 browsers/);
  assert.match(body, /2 running · 1 suspended/);
  assert.match(
    body,
    /2 terminated browsers stay in Personal\. 1 browser is still starting and can be moved once it runs\./
  );
  assert.doesNotMatch(body, new RegExp(`value="${ended}"`));
  assert.equal(moveButton(body), 'Move 3 browsers to Acme Corp');
});

test('GET /browsers/move?q= lists only the matching browsers and selects them all', async () => {
  const user = await makeUser();
  await makeShared(user);
  const a = await makeNamed(user, 'Checkout-1');
  const b = await makeNamed(user, 'checkout-2');
  const other = await makeNamed(user, 'search-1');
  const body = await (await getMoveAt(setupApp(), user, '/browsers/move?q=checkout')).text();
  assert.match(body, new RegExp(`value="${a}"`));
  assert.match(body, new RegExp(`value="${b}"`));
  assert.doesNotMatch(body, new RegExp(`value="${other}"`));
  assert.match(body, /<input type="radio" name="scope" value="selected" checked/);
  assert.match(body, /<input type="checkbox" name="matching" value="1" id="move-matching" checked/);
  assert.match(body, /Select all 2 matching/);
  assert.match(body, /<input\s+type="search"\s+name="q"\s+value="checkout"\s+form="move-search"/);
  assert.equal(moveButton(body), 'Move 2 browsers to Acme Corp');
});

test('POST /browsers/move with matching moves what the search finds, not the ids sent', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const a = await makeNamed(user, 'checkout-1');
  const b = await makeNamed(user, 'checkout-2', 'suspended');
  await makeNamed(user, 'checkout-3', 'terminated');
  const other = await makeNamed(user, 'search-1');
  const res = await postMove(setupApp(), user, {
    target: sharedId,
    scope: 'selected',
    matching: '1',
    q: 'checkout',
    browsers: other
  });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/browsers?moved=2');
  const moved = (await listBrowserInstancesByWorkspace({ workspaceId: sharedId })).data.map((x) => x.publicId);
  assert.deepEqual(moved.sort(), [a, b].sort());
});

test('POST /browsers/move refuses more than 500 ticked browsers and moves nothing', async () => {
  const user = await makeUser();
  const sharedId = await makeShared(user);
  const kept = await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const ids = [kept, ...Array.from({ length: 500 }, (_, i) => `Bx${String(i).padStart(6, '0')}`)];
  const res = await postMove(setupApp(), user, { target: sharedId, scope: 'selected', browsers: ids });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /too many to pick one at a time/);
  assert.equal((await listBrowserInstancesByWorkspace({ workspaceId: sharedId })).data.length, 0);
});

test('GET /browsers/move?target= preselects that shared workspace', async () => {
  const user = await makeUser();
  await makeShared(user, { name: 'Acme Corp' });
  const betaId = await makeShared(user, { name: 'Beta Team' });
  await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const body = await (await getMoveAt(setupApp(), user, `/browsers/move?target=${betaId}`)).text();
  assert.match(body, new RegExp(`<option value="${betaId}" selected>Beta Team</option>`));
  assert.equal(moveButton(body), 'Move 1 browser to Beta Team');
});

test('GET /browsers/move?target= ignores a workspace the user cannot move to', async () => {
  const user = await makeUser();
  await makeShared(user, { name: 'Acme Corp' });
  await makeShared(user, { name: 'Beta Team' });
  const stranger = await makeUser('stranger@example.com');
  const theirs = await makeShared(stranger, { name: 'Not Mine' });
  await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const body = await (await getMoveAt(setupApp(), user, `/browsers/move?target=${theirs}`)).text();
  assert.doesNotMatch(body, /<option value="\d+" selected>/);
});

test('GET /browsers/move puts the warning and the buttons in one panel, naming the target', async () => {
  const user = await makeUser();
  await makeShared(user);
  await makeBrowser({ workspaceId: user.personalWorkspaceId, userId: user.userId });
  const body = await (await getMove(setupApp(), user)).text();
  assert.match(body, /class="move-panel"[\s\S]*class="move-warning"[\s\S]*id="move-button"/);
  assert.match(textOf(body), /switch your project to an API key of Acme Corp\./);
  assert.doesNotMatch(body, /For these \d+ browsers/);
});
