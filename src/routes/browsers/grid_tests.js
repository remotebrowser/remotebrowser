import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { createSessionCookie } = await import('../../auth/session.js');
const { routes } = await import('./grid.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { ensurePersonalWorkspace } = await import('../../models/workspaces.js');
const { launchBrowserInstance, recordProvisionedBrowser, updateBrowserInstanceStatus } =
  await import('../../models/browsers.js');
const { closeDatabase } = await import('../../db/database.js');

test.afterEach(async () => closeDatabase());

const setupApp = () => {
  const app = new Hono();
  app.route('/browsers', routes);
  return app;
};

test('GET /browsers/grid redirects an unauthenticated visitor to /signin', async () => {
  const res = await setupApp().request('/browsers/grid');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin');
});

test('GET /browsers/grid renders each browser as a card with its name', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const workspace = await ensurePersonalWorkspace({
    userId: created.data.id,
    email: 'user@example.com',
    personalWorkspaceId: null
  });
  await launchBrowserInstance({
    workspaceId: workspace.data.workspaceId,
    userId: created.data.id,
    browserName: 'calm-otter',
    browserDescription: ''
  });
  const cookie = createSessionCookie({
    publicId: created.data.publicId,
    email: 'user@example.com',
    issuedAt: Date.now()
  });
  const res = await setupApp().request('/browsers/grid', { headers: { cookie: `session=${cookie}` } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /class="browser-grid"/);
  assert.match(body, /class="browser-grid-name" title="calm-otter">calm-otter</);
});

test('GET /browsers/grid shows a thumbnail for a browser whose VM runs, not for one still without a VM', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const workspace = await ensurePersonalWorkspace({
    userId: created.data.id,
    email: 'user@example.com',
    personalWorkspaceId: null
  });
  const workspaceId = workspace.data.workspaceId;
  const launch = async (browserName, status) => {
    const launched = await launchBrowserInstance({ workspaceId, userId: created.data.id, browserName });
    const { browserInstanceId, publicId } = launched.data;
    if (status) {
      await recordProvisionedBrowser({
        workspaceId,
        browserInstanceId,
        internalBrowserId: `Q${publicId.slice(-8)}`,
        userId: created.data.id
      });
      await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: status });
    }
    return publicId;
  };
  const running = await launch('calm-otter', 'running');
  const suspended = await launch('sleepy-otter', 'suspended');
  const starting = await launch('new-otter', null);
  const booting = await launch('busy-otter', 'starting');
  const cookie = createSessionCookie({
    publicId: created.data.publicId,
    email: 'user@example.com',
    issuedAt: Date.now()
  });
  const body = await (await setupApp().request('/browsers/grid', { headers: { cookie: `session=${cookie}` } })).text();
  assert.match(body, new RegExp(`id="screenshot-${running}"`));
  // Dimmed with the pause label instead of the status text.
  assert.match(
    body,
    new RegExp(
      `<figure class="browser-suspended-preview">\\s*<img\\s+class="browser-screenshot"\\s+id="screenshot-${suspended}"[^>]*>\\s*<figcaption class="browser-suspended-label">Suspended</figcaption>`
    )
  );
  assert.match(body, new RegExp(`id="screenshot-${suspended}"\\s+data-src="/browsers/${suspended}/view"\\s+alt=""`));
  assert.doesNotMatch(body, new RegExp(`id="screenshot-${suspended}"[^>]*\\ssrc=`));
  assert.match(body, new RegExp(`id="screenshot-${running}"\\s+src="/browsers/${running}/view\\?t=\\d+"\\s+alt=""`));
  assert.doesNotMatch(body, /class="browser-grid-status">suspended</);
  assert.doesNotMatch(
    body,
    new RegExp(`<figure class="browser-suspended-preview">\\s*<img[^>]*id="screenshot-${running}"`)
  );
  // Black until its VM screen can be read, so the card has its shape at once.
  assert.match(body, new RegExp(`id="screenshot-${starting}"`));
  assert.match(body, new RegExp(`id="screenshot-${booting}"`));
  assert.match(body, new RegExp(`id="screenshot-${running}"[^>]*loading="lazy"`));
});

test('GET /browsers/grid leaves out terminated browsers', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const workspace = await ensurePersonalWorkspace({
    userId: created.data.id,
    email: 'user@example.com',
    personalWorkspaceId: null
  });
  const gone = await launchBrowserInstance({
    workspaceId: workspace.data.workspaceId,
    userId: created.data.id,
    browserName: 'gone-lynx',
    browserDescription: ''
  });
  await updateBrowserInstanceStatus({
    workspaceId: workspace.data.workspaceId,
    browserInstanceId: gone.data.browserInstanceId,
    toStatus: 'terminated'
  });
  const cookie = createSessionCookie({
    publicId: created.data.publicId,
    email: 'user@example.com',
    issuedAt: Date.now()
  });
  const res = await setupApp().request('/browsers/grid', { headers: { cookie: `session=${cookie}` } });
  assert.doesNotMatch(await res.text(), /gone-lynx/);
});

test('GET /browsers/grid?status=terminated shows terminated browsers and keeps the filter while polling', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const workspace = await ensurePersonalWorkspace({
    userId: created.data.id,
    email: 'user@example.com',
    personalWorkspaceId: null
  });
  const gone = await launchBrowserInstance({
    workspaceId: workspace.data.workspaceId,
    userId: created.data.id,
    browserName: 'gone-lynx',
    browserDescription: ''
  });
  await updateBrowserInstanceStatus({
    workspaceId: workspace.data.workspaceId,
    browserInstanceId: gone.data.browserInstanceId,
    toStatus: 'terminated'
  });
  const cookie = createSessionCookie({
    publicId: created.data.publicId,
    email: 'user@example.com',
    issuedAt: Date.now()
  });
  const res = await setupApp().request('/browsers/grid?status=terminated', {
    headers: { cookie: `session=${cookie}` }
  });
  const body = await res.text();
  assert.match(body, /gone-lynx/);
  assert.match(body, /<div\s+id="browser-view"\s+hx-get="\/browsers\/grid\?status=terminated"\s+hx-trigger="every 3s"/);
  assert.match(body, /hx-get="\/browsers\?status=terminated"/);
});

const assertFocusablesKeepIds = (region) => {
  const tags = region.match(/<(a|button|select|textarea|input)\b[^>]*>/g) ?? [];
  assert.ok(tags.length > 0, 'the polled region has focusable elements');
  assert.deepEqual(
    tags.filter((tag) => !/\sid="/.test(tag) && !/type="hidden"/.test(tag)),
    []
  );
  const ids = [...region.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
};

test('GET /browsers/grid gives every card in the polled #browser-view a stable id, so focus survives the poll', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const workspace = await ensurePersonalWorkspace({
    userId: created.data.id,
    email: 'user@example.com',
    personalWorkspaceId: null
  });
  const workspaceId = workspace.data.workspaceId;
  const otter = await launchBrowserInstance({ workspaceId, userId: created.data.id, browserName: 'calm-otter' });
  const fox = await launchBrowserInstance({ workspaceId, userId: created.data.id, browserName: 'brave-fox' });
  const cookie = createSessionCookie({
    publicId: created.data.publicId,
    email: 'user@example.com',
    issuedAt: Date.now()
  });
  const body = await (await setupApp().request('/browsers/grid', { headers: { cookie: `session=${cookie}` } })).text();
  assert.match(body, new RegExp(`id="browser-card-${otter.data.publicId}"`));
  assert.match(body, new RegExp(`id="browser-card-${fox.data.publicId}"`));
  assertFocusablesKeepIds(body.match(/id="browser-view"[\s\S]*?<div class="browser-table-actions">/)[0]);
});

test('GET /browsers/grid offers the move only when the personal workspace has a browser to move', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const workspace = await ensurePersonalWorkspace({
    userId: created.data.id,
    email: 'user@example.com',
    personalWorkspaceId: null
  });
  const cookie = createSessionCookie({
    publicId: created.data.publicId,
    email: 'user@example.com',
    issuedAt: Date.now()
  });
  const grid = async () =>
    (await setupApp().request('/browsers/grid', { headers: { cookie: `session=${cookie}` } })).text();
  assert.doesNotMatch(await grid(), /<a href="\/browsers\/move"/);
  const launched = await launchBrowserInstance({
    workspaceId: workspace.data.workspaceId,
    userId: created.data.id,
    browserName: 'calm-otter'
  });
  await updateBrowserInstanceStatus({
    workspaceId: workspace.data.workspaceId,
    browserInstanceId: launched.data.browserInstanceId,
    toStatus: 'running'
  });
  assert.match(await grid(), /<a href="\/browsers\/move"/);
});
