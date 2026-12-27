import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { createSessionCookie } = await import('../../auth/session.js');
const { routes } = await import('./index.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { ensurePersonalWorkspace } = await import('../../models/workspaces.js');
const { launchBrowserInstance, recordProvisionedBrowser } = await import('../../models/browsers.js');
const { recordNetworkUsage } = await import('../../models/network-usage.js');
const { closeDatabase } = await import('../../db/database.js');

test.afterEach(async () => closeDatabase());

const setupApp = () => {
  const app = new Hono();
  app.route('/usage', routes);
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
  return launched.data.publicId;
};

test('GET /usage redirects an anonymous visitor to /signin', async () => {
  const res = await setupApp().request('/usage');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin');
});

test('GET /usage with no traffic draws an empty chart and says so', async () => {
  await makeUser();
  const res = await get('/usage');
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /aria-current="page">Network usage/);
  assert.match(body, /id="usage-range-24h" aria-current="page"/);
  assert.match(body, /<path class="usage-bars-rx" d="" \/>/);
  assert.match(body, /No browser used the network in this time range\./);
  assert.doesNotMatch(body, /Show as a table/);
});

test('GET /usage sums the workspace, ranks its browsers, and links to each', async () => {
  const workspaceId = await makeUser();
  const busy = await makeBrowser(workspaceId, 'busy-browser', 'vm-busy');
  await makeBrowser(workspaceId, 'quiet-browser', 'vm-quiet');
  const now = Date.now();
  await recordNetworkUsage({ internalBrowserId: 'vm-busy', rx: 5_000_000, tx: 20_000, timestamp: now });
  await recordNetworkUsage({ internalBrowserId: 'vm-quiet', rx: 1000, tx: 500, timestamp: now });

  const all = await (await get('/usage?range=1h')).text();
  assert.match(all, /id="usage-range-1h" aria-current="page"/);
  assert.match(all, /<dd>5 MB<\/dd>/);
  assert.match(all, /<dd>21 kB<\/dd>/);
  assert.match(all, /Show as a table/);
  assert.ok(all.indexOf('busy-browser') < all.indexOf('quiet-browser'), 'the busiest browser first');
  assert.match(all, new RegExp(`href="/browsers/${busy}/usage\\?range=1h"`));
});

test('GET /usage animates the bars on the first load, not on the refresh of each minute', async () => {
  await makeUser();
  const first = await get('/usage');
  assert.equal(first.headers.get('vary'), 'HX-Request');
  assert.match(await first.text(), /usage-bars-grow/);
  const refresh = await setupApp().request('/usage', { headers: { 'cookie': sessionCookie(), 'HX-Request': 'true' } });
  assert.doesNotMatch(await refresh.text(), /usage-bars-grow/);
});

test('GET /usage with an unknown range shows 24 hours', async () => {
  await makeUser();
  const body = await (await get('/usage?range=1y')).text();
  assert.match(body, /id="usage-range-24h" aria-current="page"/);
  assert.match(body, /the browsers in this workspace/);
});
