import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import sharp from 'sharp';

process.env.PGLITE_DATA_DIR = 'memory://';

// A VM client with no real VMs. refreshPage resolves a CDP URL through it,
// which the injected fake pool ignores, so nothing is dialed. Nothing is
// saved on disk.
// A real JPEG, since the screen is served as WebP made from it.
const VNC_JPEG = await sharp({ create: { width: 64, height: 36, channels: 3, background: '#c03030' } })
  .jpeg()
  .toBuffer();
const { setVmClient } = await import('../../../vm/index.js');
setVmClient({
  resolveCdpUrl: async (browserId) => `ws://vm.test/devtools/browser/${browserId}`,
  listSuspendedPreviews: async () => [],
  readSuspendedPreview: async () => null,
  saveScreenshot: async () => {},
  readSavedScreenshot: async () => null,
  readAnySavedScreenshot: async () => null,
  captureScreen: async (browserId) => (browserId === 'br-linux' ? VNC_JPEG : null)
});

const FAKE_JPEG = Buffer.from('not a real jpeg, just something to round-trip', 'utf8');
const BROWSER_ID = 'br-1';

const { createSessionCookie } = await import('../../../auth/session.js');
const { routes } = await import('./view.js');
const { cache } = await import('../../../screenshots.js');
const { stopScreens } = await import('../../../screens.js');
const { findOrCreateUser } = await import('../../../models/users.js');
const { ensurePersonalWorkspace } = await import('../../../models/workspaces.js');
const { launchBrowserInstance, recordProvisionedBrowser, updateBrowserInstanceStatus, getBrowserInstanceByPublicId } =
  await import('../../../models/browsers.js');
const { closeDatabase } = await import('../../../db/database.js');

test.afterEach(async () => {
  stopScreens();
  await closeDatabase();
});

// Each test starts with an empty cache and a fake pool whose capture result it
// picks, so no worker thread or CDP dial runs.
let captureResult;
const resetScreenshots = () => {
  captureResult = { data: FAKE_JPEG };
  cache.screenshots = new Map();
  cache.inFlight = new Map();
  cache.pool = {
    capture: async () => captureResult,
    close: async () => {}
  };
};
test.beforeEach(resetScreenshots);

// The VM screen, re-encoded as WebP.
const assertScreen = async (res, { width = 64 } = {}) => {
  assert.equal(res.headers.get('content-type'), 'image/webp');
  const { format, width: served } = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
  assert.equal(format, 'webp');
  assert.equal(served, width);
};

const isBlackScreen = (res) => res.headers.get('content-type') === 'image/svg+xml';

const isPng = (buffer) => buffer[0] === 0x89 && buffer.subarray(1, 4).toString('latin1') === 'PNG';

// Lets the fire-and-forget capture queued by a miss settle.
const flush = () => new Promise((resolve) => setImmediate(resolve));

const setupApp = () => {
  const app = new Hono();
  app.route('/browsers', routes);
  return app;
};

let userId;
let userPublicId;

const makeSessionCookie = (over = {}) =>
  createSessionCookie({ publicId: userPublicId, email: 'user@example.com', issuedAt: Date.now(), ...over });

// Seeds the signed-in user and its personal workspace, returning the id.
const makeUser = async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  userId = created.data.id;
  userPublicId = created.data.publicId;
  const workspace = await ensurePersonalWorkspace({
    userId,
    email: 'user@example.com',
    personalWorkspaceId: null
  });
  return workspace.data.workspaceId;
};

// Launches a browser, marks it provisioned with the given internal id, and sets
// its status - the shape every test below needs.
const makeBrowser = async (workspaceId, { internalBrowserId, status }) => {
  const launched = await launchBrowserInstance({
    workspaceId,
    userId,
    browserName: 'calm-otter',
    browserDescription: ''
  });
  const browserInstanceId = launched.data.browserInstanceId;
  if (internalBrowserId) {
    await recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId, userId });
  }
  if (status) {
    await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: status });
  }
  return launched.data.publicId;
};

// Status update runs unawaited after the response; poll the real row for it.
const settleStatus = async (workspaceId, publicId, predicate) => {
  for (let i = 0; i < 100; i += 1) {
    const fetched = await getBrowserInstanceByPublicId({ workspaceId, publicId });
    if (predicate(fetched.data.status)) {
      return fetched.data.status;
    }
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return (await getBrowserInstanceByPublicId({ workspaceId, publicId })).data.status;
};

test('GET /browsers/:browserId/pages/:pageId/view redirects an unauthenticated visitor to /signin', async () => {
  const app = setupApp();
  const res = await app.request('/browsers/999999/pages/page1/view');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin');
});

test('GET /browsers/:browserId/pages/:pageId/view returns 404 when the browser does not exist', async () => {
  await makeUser();
  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request('/browsers/999998/pages/page1/view', { headers: { cookie: `session=${cookie}` } });
  assert.equal(res.status, 404);
});

test('GET /browsers/:browserId/pages/:pageId/view answers 503 while the browser is still starting', async () => {
  const workspaceId = await makeUser();
  // No recordProvisionedBrowser call: internalBrowserId stays empty, status 'starting'.
  const browserPublicId = await makeBrowser(workspaceId, {});

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request(`/browsers/${browserPublicId}/pages/page1/view`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.equal(res.status, 503);
});

test('GET /browsers/:browserId/pages/:pageId/view returns the cached JPEG of that page', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID, status: 'running' });
  cache.screenshots.set(`${BROWSER_ID}:page1`, {
    browserId: BROWSER_ID,
    pageId: 'page1',
    data: FAKE_JPEG,
    timestamp: Date.now()
  });

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request(`/browsers/${browserPublicId}/pages/page1/view`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal(res.headers.get('cache-control'), 'no-store, no-cache, must-revalidate');
  assert.equal(res.headers.get('pragma'), 'no-cache');
  assert.equal(res.headers.get('expires'), '0');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), FAKE_JPEG);
});

test('GET /browsers/:browserId/pages/:pageId/view serves a transparent placeholder while the cache warms', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID, status: 'running' });

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request(`/browsers/${browserPublicId}/pages/page1/view`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  const body = Buffer.from(await res.arrayBuffer());
  assert.ok(isPng(body), 'the placeholder must be a PNG');
  assert.notDeepEqual(body, FAKE_JPEG, 'a miss must not serve the page frame');
});

test('GET /browsers/:browserId/pages/:pageId/view queues a capture on a miss so the next request hits the cache', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID, status: 'running' });

  const app = setupApp();
  const cookie = makeSessionCookie();
  const first = await app.request(`/browsers/${browserPublicId}/pages/page1/view`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.ok(isPng(Buffer.from(await first.arrayBuffer())));

  await flush();
  const second = await app.request(`/browsers/${browserPublicId}/pages/page1/view`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.deepEqual(Buffer.from(await second.arrayBuffer()), FAKE_JPEG);
});

// A successful capture proves reachability; it also feeds nextBrowserStatus.
test('GET /browsers/:browserId/pages/:pageId/view opportunistically marks a recovering browser running on a successful capture', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID, status: 'error' });

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request(`/browsers/${browserPublicId}/pages/page1/view`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.equal(res.status, 200);
  const status = await settleStatus(workspaceId, browserPublicId, (s) => s === 'running');
  assert.equal(status, 'running', 'the status write should have run');
});

// NO_SUCH_PAGE means live: it only comes after the CDP connection answered.
test('GET /browsers/:browserId/pages/:pageId/view still marks the browser running when the specific page is gone', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID, status: 'error' });
  captureResult = { error: 'NO_SUCH_PAGE' };

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request(`/browsers/${browserPublicId}/pages/page1/view`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.equal(res.status, 200);
  const status = await settleStatus(workspaceId, browserPublicId, (s) => s === 'running');
  assert.equal(status, 'running', 'the status write should have run despite the missing page');
});

test('GET /browsers/:browserId/pages/:pageId/view writes nothing when an already-running browser stays connected', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID, status: 'running' });

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request(`/browsers/${browserPublicId}/pages/page1/view`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.equal(res.status, 200);
  // Settle first so a fire-and-forget write could appear before asserting none.
  await settleStatus(workspaceId, browserPublicId, () => false);
  const fetched = await getBrowserInstanceByPublicId({ workspaceId, publicId: browserPublicId });
  assert.equal(fetched.data.status, 'running');
});

for (const status of ['running', 'error']) {
  test(`GET /browsers/:browserId/pages/:pageId/view keeps the status ${status} when the capture fails`, async () => {
    const workspaceId = await makeUser();
    const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID, status });
    captureResult = { error: 'CDP_ERROR' };

    const app = setupApp();
    const cookie = makeSessionCookie();
    const res = await app.request(`/browsers/${browserPublicId}/pages/page1/view`, {
      headers: { cookie: `session=${cookie}` }
    });
    assert.equal(res.status, 200);
    await settleStatus(workspaceId, browserPublicId, () => false);
    const fetched = await getBrowserInstanceByPublicId({ workspaceId, publicId: browserPublicId });
    assert.equal(fetched.data.status, status);
  });
}

test('GET /browsers/:browserId/pages/:pageId/view redirects to / and clears a stale active workspace', async () => {
  await makeUser();
  const app = setupApp();
  const cookie = makeSessionCookie({ activeWorkspaceId: 3333 });
  const res = await app.request('/browsers/999999/pages/page1/view', { headers: { cookie: `session=${cookie}` } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
});

test('GET /browsers/:browserId/screen serves the VM screen of a running browser, and black before its VM runs', async () => {
  const workspaceId = await makeUser();
  const cookie = makeSessionCookie();
  const running = await makeBrowser(workspaceId, { internalBrowserId: 'br-linux', status: 'running' });
  const res = await setupApp().request(`/browsers/${running}/screen`, { headers: { cookie: `session=${cookie}` } });
  assert.match(res.headers.get('cache-control'), /no-store/);
  await assertScreen(res);

  const starting = await makeBrowser(workspaceId, {});
  const black = await setupApp().request(`/browsers/${starting}/screen`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.ok(isBlackScreen(black));

  const missing = await setupApp().request('/browsers/nope/screen', { headers: { cookie: `session=${cookie}` } });
  assert.equal(missing.status, 404);
});

test('GET /browsers/:browserId/view shows the VM screen of a running browser with no page frame yet', async () => {
  const workspaceId = await makeUser();
  const publicId = await makeBrowser(workspaceId, { internalBrowserId: 'br-linux', status: 'running' });
  const res = await setupApp().request(`/browsers/${publicId}/view`, {
    headers: { cookie: `session=${makeSessionCookie()}` }
  });
  await assertScreen(res);
});

test('GET /browsers/:browserId/screen shrinks the VM screen to the viewer, never enlarging it', async () => {
  const workspaceId = await makeUser();
  const cookie = makeSessionCookie();
  const publicId = await makeBrowser(workspaceId, { internalBrowserId: 'br-linux', status: 'running' });
  const small = await setupApp().request(`/browsers/${publicId}/screen?w=16&dpr=2`, {
    headers: { cookie: `session=${cookie}` }
  });
  await assertScreen(small, { width: 32 });
  const large = await setupApp().request(`/browsers/${publicId}/screen?w=500`, {
    headers: { cookie: `session=${cookie}` }
  });
  await assertScreen(large, { width: 64 });
});

test('GET /browsers/:browserId/view is black for a browser whose VM has not started', async () => {
  const workspaceId = await makeUser();
  const publicId = await makeBrowser(workspaceId, {});
  const res = await setupApp().request(`/browsers/${publicId}/view`, {
    headers: { cookie: `session=${makeSessionCookie()}` }
  });
  assert.equal(res.status, 200);
  assert.ok(isBlackScreen(res));
});

// Until CDP lists a page, the VM screen stands in for it.
test('GET /browsers/:browserId/screen and /view serve the VM screen of a running Linux browser with no page yet', async () => {
  const workspaceId = await makeUser();
  const cookie = makeSessionCookie();
  const publicId = await makeBrowser(workspaceId, { internalBrowserId: 'br-linux', status: 'running' });
  for (const route of ['screen', 'view']) {
    const res = await setupApp().request(`/browsers/${publicId}/${route}`, {
      headers: { cookie: `session=${cookie}` }
    });
    await assertScreen(res);
  }
});

test('GET /browsers/:browserId/screen is black once the browser stops', async () => {
  const workspaceId = await makeUser();
  const publicId = await makeBrowser(workspaceId, { internalBrowserId: 'br-linux', status: 'terminated' });
  const res = await setupApp().request(`/browsers/${publicId}/screen`, {
    headers: { cookie: `session=${makeSessionCookie()}` }
  });
  assert.ok(isBlackScreen(res));
});

test('GET /browsers/:browserId/view lets the viewer keep a suspended frame, and answers 304 while it is unchanged', async () => {
  const workspaceId = await makeUser();
  const cookie = makeSessionCookie();
  const publicId = await makeBrowser(workspaceId, { internalBrowserId: 'br-asleep', status: 'suspended' });
  cache.firstPages.set('br-asleep', 'page1');
  cache.screenshots.set('br-asleep:page1', {
    browserId: 'br-asleep',
    pageId: 'page1',
    data: FAKE_JPEG,
    timestamp: Date.now()
  });
  const first = await setupApp().request(`/browsers/${publicId}/view`, { headers: { cookie: `session=${cookie}` } });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('content-type'), 'image/jpeg');
  assert.equal(first.headers.get('cache-control'), 'private, no-cache');
  const etag = first.headers.get('etag');
  assert.match(etag, /^"[A-Za-z0-9_-]+"$/);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), FAKE_JPEG);

  const unchanged = await setupApp().request(`/browsers/${publicId}/view`, {
    headers: { 'cookie': `session=${cookie}`, 'if-none-match': etag }
  });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get('etag'), etag);
  assert.equal((await unchanged.arrayBuffer()).byteLength, 0);

  cache.screenshots.set('br-asleep:page1', {
    browserId: 'br-asleep',
    pageId: 'page1',
    data: Buffer.from('a newer frame'),
    timestamp: Date.now()
  });
  const changed = await setupApp().request(`/browsers/${publicId}/view`, {
    headers: { 'cookie': `session=${cookie}`, 'if-none-match': etag }
  });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('etag'), etag);
  cache.firstPages.delete('br-asleep');
});

test('GET /browsers/:browserId/view never caches the placeholder of a suspended browser with no saved frame', async () => {
  const workspaceId = await makeUser();
  const publicId = await makeBrowser(workspaceId, { internalBrowserId: 'br-blank', status: 'suspended' });
  const res = await setupApp().request(`/browsers/${publicId}/view`, {
    headers: { cookie: `session=${makeSessionCookie()}` }
  });
  assert.equal(res.status, 200);
  assert.ok(isPng(Buffer.from(await res.arrayBuffer())));
  assert.equal(res.headers.get('cache-control'), 'no-store, no-cache, must-revalidate');
  assert.equal(res.headers.get('etag'), null);
});
