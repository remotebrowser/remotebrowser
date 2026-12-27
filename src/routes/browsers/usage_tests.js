import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { createSessionCookie } = await import('../../auth/session.js');
const { routes } = await import('./usage.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { ensurePersonalWorkspace } = await import('../../models/workspaces.js');
const { launchBrowserInstance, recordProvisionedBrowser, updateBrowserInstanceStatus } =
  await import('../../models/browsers.js');
const { recordNetworkUsage } = await import('../../models/network-usage.js');
const { closeDatabase } = await import('../../db/database.js');

test.afterEach(async () => closeDatabase());

const setupApp = () => {
  const app = new Hono();
  app.route('/browsers', routes);
  return app;
};

let userId;
let userPublicId;

const sessionCookie = () =>
  `session=${createSessionCookie({ publicId: userPublicId, email: 'user@example.com', issuedAt: Date.now() })}`;

const get = (path) => setupApp().request(path, { headers: { cookie: sessionCookie() } });

const makeUser = async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  userId = created.data.id;
  userPublicId = created.data.publicId;
  const workspace = await ensurePersonalWorkspace({ userId, email: 'user@example.com', personalWorkspaceId: null });
  return workspace.data.workspaceId;
};

const makeBrowser = async (workspaceId, name, internalBrowserId) => {
  const launched = await launchBrowserInstance({ workspaceId, userId, browserName: name });
  await recordProvisionedBrowser({
    workspaceId,
    browserInstanceId: launched.data.browserInstanceId,
    internalBrowserId,
    userId
  });
  return launched.data;
};

test('GET /browsers/:browserId/usage redirects an anonymous visitor to /signin', async () => {
  const res = await setupApp().request('/browsers/Bnope22/usage');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin');
});

test('GET /browsers/:browserId/usage shows only that browser, also after it is terminated', async () => {
  const workspaceId = await makeUser();
  const busy = await makeBrowser(workspaceId, 'busy-browser', 'vm-busy');
  await makeBrowser(workspaceId, 'other-browser', 'vm-other');
  const now = Date.now();
  await recordNetworkUsage({ internalBrowserId: 'vm-busy', rx: 5_000_000, tx: 20_000, timestamp: now });
  await recordNetworkUsage({ internalBrowserId: 'vm-other', rx: 1000, tx: 500, timestamp: now });
  await updateBrowserInstanceStatus({
    workspaceId,
    browserInstanceId: busy.browserInstanceId,
    toStatus: 'terminated'
  });

  const res = await get(`/browsers/${busy.publicId}/usage?range=1h`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /<strong>busy-browser<\/strong>/);
  assert.match(body, /<dd>5 MB<\/dd>/);
  assert.match(body, /<dd>20 kB<\/dd>/);
  assert.match(body, /<path class="usage-bars-tx" d="M/);
  assert.doesNotMatch(body, /other-browser/);
  assert.match(body, new RegExp(`href="/browsers/${busy.publicId}/usage\\?range=7d"`));
});

test('GET /browsers/:browserId/usage answers 404 for an unknown browser, or one of another workspace', async () => {
  await makeUser();
  assert.equal((await get('/browsers/Bnope22/usage')).status, 404);

  const stranger = await findOrCreateUser({ email: 'stranger@example.com' });
  const theirs = await ensurePersonalWorkspace({
    userId: stranger.data.id,
    email: 'stranger@example.com',
    personalWorkspaceId: null
  });
  const browser = await makeBrowser(theirs.data.workspaceId, 'secret-browser', 'vm-secret');
  const res = await get(`/browsers/${browser.publicId}/usage`);
  assert.equal(res.status, 404);
  assert.doesNotMatch(await res.text(), /secret-browser/);
});
