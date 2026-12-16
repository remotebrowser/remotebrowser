import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

// A VM client with no real VMs, so frames are never saved on disk.
const { setVmClient } = await import('../../../vm/index.js');
setVmClient({
  resolveCdpUrl: async (browserId) => `ws://vm.test/devtools/browser/${browserId}`,
  listSuspendedPreviews: async () => [],
  readSuspendedPreview: async () => null,
  saveScreenshot: async () => {},
  readSavedScreenshot: async () => null,
  readAnySavedScreenshot: async () => null
});

const BROWSER_ID = 'br-1';

const { default: sharp } = await import('sharp');

// The route re-encodes every frame, so the test frame must be a real image.
const FAKE_JPEG = await sharp({ create: { width: 800, height: 400, channels: 3, background: '#888' } })
  .jpeg()
  .toBuffer();

const { createSessionCookie } = await import('../../../auth/session.js');
const { routes } = await import('./frame.js');
const { cache } = await import('../../../screencast.js');
const { findOrCreateUser } = await import('../../../models/users.js');
const { ensurePersonalWorkspace } = await import('../../../models/workspaces.js');
const { launchBrowserInstance, recordProvisionedBrowser, updateBrowserInstanceStatus } =
  await import('../../../models/browsers.js');
const { resetDatabase } = await import('../../../db/test-database.js');

test.afterEach(async () => resetDatabase());

// Skips the CDP dial.
const seedScreencast = ({ pageId = 'page1', frame = { seq: 5, data: FAKE_JPEG, timestamp: Date.now() } } = {}) => {
  const entry = {
    key: `${BROWSER_ID}:${pageId}`,
    frame,
    waiters: new Set(),
    lastRead: Date.now(),
    closed: false,
    unacked: null,
    socket: null,
    sessionId: null,
    send: null,
    ready: Promise.resolve({ ok: true }),
    idleTimer: null
  };
  cache.screencasts.set(entry.key, entry);
  return entry;
};
test.beforeEach(() => {
  cache.screencasts = new Map();
});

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

// Launches a browser and marks it provisioned with the given internal id.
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

test('GET /browsers/:browserId/pages/:pageId/frame redirects an unauthenticated visitor to /signin', async () => {
  const app = setupApp();
  const res = await app.request('/browsers/999999/pages/page1/frame');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin');
});

test('GET /browsers/:browserId/pages/:pageId/frame returns 404 when the browser does not exist', async () => {
  await makeUser();
  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request('/browsers/999998/pages/page1/frame', { headers: { cookie: `session=${cookie}` } });
  assert.equal(res.status, 404);
});

test('GET /browsers/:browserId/pages/:pageId/frame answers 503 while the browser is still starting', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, {});

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request(`/browsers/${browserPublicId}/pages/page1/frame`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.equal(res.status, 503);
});

test('GET /browsers/:browserId/pages/:pageId/frame returns the latest frame as WebP with its sequence number', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID });
  seedScreencast();

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request(`/browsers/${browserPublicId}/pages/page1/frame?after=4`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/webp');
  assert.equal(res.headers.get('x-frame-seq'), '5');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const meta = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, 800);
});

test('GET /browsers/:browserId/pages/:pageId/frame holds the request until a newer frame arrives', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID });
  const entry = seedScreencast();

  const app = setupApp();
  const cookie = makeSessionCookie();
  const pending = app.request(`/browsers/${browserPublicId}/pages/page1/frame?after=5`, {
    headers: { cookie: `session=${cookie}` }
  });
  while (entry.waiters.size === 0) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  entry.frame = { seq: 6, data: FAKE_JPEG, timestamp: Date.now() };
  for (const wake of [...entry.waiters]) {
    wake({ data: entry.frame });
  }
  const res = await pending;
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-frame-seq'), '6');
});

test('GET /browsers/:browserId/pages/:pageId/frame answers 404 when the page is gone', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID });
  const entry = seedScreencast();
  entry.ready = Promise.resolve({ error: 'NO_SUCH_PAGE' });

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request(`/browsers/${browserPublicId}/pages/page1/frame`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.equal(res.status, 404);
});

test('GET /browsers/:browserId/pages/:pageId/frame answers 502 when the screencast cannot start', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID });
  const entry = seedScreencast();
  entry.ready = Promise.resolve({ error: 'CONNECT_TIMEOUT' });

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request(`/browsers/${browserPublicId}/pages/page1/frame`, {
    headers: { cookie: `session=${cookie}` }
  });
  assert.equal(res.status, 502);
});

test('GET frame resizes the frame to the w query parameter', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID });
  seedScreencast();
  const app = setupApp();
  const cookie = `session=${makeSessionCookie()}`;
  const smaller = await app.request(`/browsers/${browserPublicId}/pages/page1/frame?w=200`, { headers: { cookie } });
  assert.equal(smaller.status, 200);
  const meta = await sharp(Buffer.from(await smaller.arrayBuffer())).metadata();
  assert.equal(meta.width, 200);
  assert.equal(meta.height, 100);
  // A frame is never enlarged.
  const larger = await app.request(`/browsers/${browserPublicId}/pages/page1/frame?w=1600`, { headers: { cookie } });
  assert.equal((await sharp(Buffer.from(await larger.arrayBuffer())).metadata()).width, 800);
});

test('GET frame scales the w query parameter by the device pixel ratio', async () => {
  const workspaceId = await makeUser();
  const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID });
  seedScreencast();
  const app = setupApp();
  const cookie = `session=${makeSessionCookie()}`;
  const frameWidth = async (query) => {
    const res = await app.request(`/browsers/${browserPublicId}/pages/page1/frame?${query}`, { headers: { cookie } });
    assert.equal(res.status, 200);
    return (await sharp(Buffer.from(await res.arrayBuffer())).metadata()).width;
  };
  assert.equal(await frameWidth('w=200&dpr=2'), 400);
  // The ratio stops at 2, so a 3x display does not ask for a larger frame.
  assert.equal(await frameWidth('w=200&dpr=3'), 400);
  // A missing or invalid ratio keeps the frame at CSS pixels.
  assert.equal(await frameWidth('w=200&dpr=nope'), 200);
});

for (const status of ['suspended', 'terminated']) {
  test(`GET /browsers/:browserId/pages/:pageId/frame returns 404 and no frame for a ${status} browser`, async () => {
    const workspaceId = await makeUser();
    const browserPublicId = await makeBrowser(workspaceId, { internalBrowserId: BROWSER_ID, status });
    seedScreencast();
    const app = setupApp();
    const cookie = makeSessionCookie();
    const res = await app.request(`/browsers/${browserPublicId}/pages/page1/frame`, {
      headers: { cookie: `session=${cookie}` }
    });
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('content-type')?.startsWith('image/'), false);
  });
}
