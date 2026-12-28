import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Hono } from 'hono';
import { WebSocketServer } from 'ws';

// Set before the routes pull in ../../config, which freezes what it read.
process.env.PGLITE_DATA_DIR = 'memory://';

const { sign } = await import('../../auth/signing.js');
const { createSessionCookie } = await import('../../auth/session.js');
const { routes, suspendBrowserInstance } = await import('./suspend.js');
const { routes: showRoutes } = await import('./show.js');
const { routes: viewRoutes } = await import('./pages/view.js');
const { callPageTool, closePageSessions, connectPlaywright, setPageConnector } = await import('../mcp/page.js');
const { setVmClient } = await import('../../vm/index.js');
const { cache: screenshotCache } = await import('../../screenshots.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { ensurePersonalWorkspace, createWorkspace, createCollaborator } = await import('../../models/workspaces.js');
const {
  launchBrowserInstance,
  recordProvisionedBrowser,
  getBrowserInstance,
  updateBrowserInstanceStatus,
  transitionBrowserInstanceStatus
} = await import('../../models/browsers.js');

const setupApp = () => {
  const app = new Hono();
  app.use((c, next) => {
    c.set('secureHeadersNonce', 'test-nonce-value');
    return next();
  });
  app.route('/browsers', routes);
  app.route('/browsers', showRoutes);
  app.route('/browsers', viewRoutes);
  return app;
};

// A fake VM client that records calls and can be told to fail, so no QEMU is
// needed. With no CDP URL, the monitor started after a resume gives up at once
// instead of dialing.
const fakeVms = (overrides = {}) => {
  const calls = [];
  const record = (name, result) => async (args) => {
    calls.push({ name, args });
    if (result instanceof Error) throw result;
    return result;
  };
  setVmClient({
    suspendBrowser: record('suspendBrowser', undefined),
    resumeBrowser: record('resumeBrowser', { browserId: 'Qabc12345' }),
    browserIsRunning: record('browserIsRunning', true),
    resolveCdpUrl: record('resolveCdpUrl', null),
    ...overrides
  });
  return calls;
};
const names = (calls) => calls.map(({ name }) => name);

let userId;
let userPublicId;

const cookie = () =>
  `session=${createSessionCookie({ publicId: userPublicId, email: 'user@example.com', issuedAt: Date.now() })}; csrf_id=${'a'.repeat(32)}`;
const csrfToken = () => {
  const expires = Date.now() + 15 * 60 * 1000;
  return `${expires}.${sign(`csrf.${'a'.repeat(32)}.${expires}`)}`;
};

const makeUser = async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  userId = created.data.id;
  userPublicId = created.data.publicId;
  const workspace = await ensurePersonalWorkspace({ userId, email: 'user@example.com', personalWorkspaceId: null });
  return workspace.data.workspaceId;
};

// A provisioned browser in `status`, created by `creatorId` (the signed-in user by default).
const makeBrowser = async (workspaceId, { status = 'running', creatorId = userId } = {}) => {
  const launched = await launchBrowserInstance({ workspaceId, userId: creatorId, browserName: 'calm-otter' });
  const { browserInstanceId, publicId } = launched.data;
  await recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId: 'Qabc12345', userId: creatorId });
  await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: 'running' });
  if (status === 'suspended') {
    await transitionBrowserInstanceStatus({
      workspaceId,
      browserInstanceId,
      fromStatuses: ['running'],
      toStatus: 'suspended'
    });
  }
  const statusNow = async () => (await getBrowserInstance({ workspaceId, browserInstanceId })).data.status;
  return { publicId, browserInstanceId, statusNow };
};

const post = (app, path, workspaceId, { csrf = csrfToken(), htmx = false } = {}) =>
  app.request(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'cookie': cookie(),
      ...(htmx && { 'hx-request': 'true' })
    },
    body: new URLSearchParams({ workspace: workspaceId, csrf }).toString()
  });

test('GET /browsers/:browserId/suspend asks to confirm, without the warning that terminating has', async () => {
  const workspaceId = await makeUser();
  const { publicId } = await makeBrowser(workspaceId);
  const res = await setupApp().request(`/browsers/${publicId}/suspend`, { headers: { cookie: cookie() } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Suspending <strong>calm-otter<\/strong>/);
  assert.doesNotMatch(body, /cannot be undone/i);
  assert.doesNotMatch(body, /name="name"/);
  assert.match(body, new RegExp(`action="/browsers/${publicId}/suspend"`));
  assert.match(body, new RegExp(`name="workspace" value="${workspaceId}"`));
  assert.match(body, /<button type="submit" class="btn-primary">Suspend</);
  assert.match(body, new RegExp(`hx-post="/browsers/${publicId}/suspend"`));
  assert.match(body, /class="busy-message" role="status">Suspending\.\.\.</);
  assert.match(body, /<script nonce="test-nonce-value">/);
  assert.match(body, new RegExp(`href="/browsers/${publicId}" class="btn-secondary">Cancel`));
});

test('GET /browsers/:browserId/suspend sends a browser that is not running back to its page', async () => {
  const workspaceId = await makeUser();
  const { publicId } = await makeBrowser(workspaceId, { status: 'suspended' });
  const res = await setupApp().request(`/browsers/${publicId}/suspend`, { headers: { cookie: cookie() } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), `/browsers/${publicId}`);
});

test('POST /browsers/:browserId/suspend suspends the VM and marks the browser suspended', async () => {
  const workspaceId = await makeUser();
  const { publicId, statusNow } = await makeBrowser(workspaceId);
  const calls = fakeVms();
  const res = await post(setupApp(), `/browsers/${publicId}/suspend`, workspaceId);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), `/browsers/${publicId}`);
  // Before it, the page pictures look up the CDP URL, which the fake has not.
  assert.deepEqual(
    calls.filter(({ name }) => name !== 'resolveCdpUrl'),
    [{ name: 'suspendBrowser', args: 'Qabc12345' }]
  );
  assert.equal(await statusNow(), 'suspended');
});

test('POST /browsers/:browserId/suspend keeps a picture of each page, taken before the VM stops', async (t) => {
  const workspaceId = await makeUser();
  const { publicId } = await makeBrowser(workspaceId);
  const order = [];
  const saved = [];
  fakeVms({
    resolveCdpUrl: async () => 'ws://127.0.0.1:9/devtools/browser/x',
    suspendBrowser: async (browserId, { previews }) => {
      order.push('suspend');
      saved.push(...previews);
    }
  });
  const { listPages, pool } = screenshotCache;
  t.after(() => {
    screenshotCache.listPages = listPages;
    screenshotCache.pool = pool;
    screenshotCache.screenshots.clear();
  });
  screenshotCache.listPages = async () => ({
    data: [
      { targetId: 'page0', title: 'First', url: 'https://example.com/0' },
      { targetId: 'page1', title: 'Second', url: 'https://example.com/1' },
      { targetId: 'page2', title: 'Broken', url: 'https://example.com/2' }
    ]
  });
  screenshotCache.pool = {
    capture: async ({ pageId }) => {
      order.push(`capture ${pageId}`);
      return pageId === 'page2' ? { error: 'NO_SUCH_PAGE' } : { data: Buffer.from(`jpeg of ${pageId}`) };
    },
    close: async () => {}
  };
  const res = await post(setupApp(), `/browsers/${publicId}/suspend`, workspaceId);
  assert.equal(res.status, 303);
  // Captured while the browser still runs; a page that fails is left out.
  assert.equal(order.at(-1), 'suspend');
  assert.deepEqual(
    saved.map(({ pageId, title, url, data }) => ({ pageId, title, url, data: data.toString() })),
    [
      { pageId: 'page0', title: 'First', url: 'https://example.com/0', data: 'jpeg of page0' },
      { pageId: 'page1', title: 'Second', url: 'https://example.com/1', data: 'jpeg of page1' }
    ]
  );
});

test('POST /browsers/:browserId/suspend from htmx redirects to the browser page', async () => {
  const workspaceId = await makeUser();
  const { publicId, statusNow } = await makeBrowser(workspaceId);
  fakeVms();
  const res = await post(setupApp(), `/browsers/${publicId}/suspend`, workspaceId, { htmx: true });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('hx-redirect'), `/browsers/${publicId}`);
  assert.equal(await statusNow(), 'suspended');
});

test('another server cannot mark a browser gone while its suspend stops the VM', async () => {
  const workspaceId = await makeUser();
  const { publicId, browserInstanceId, statusNow } = await makeBrowser(workspaceId);
  const seen = [];
  fakeVms({
    suspendBrowser: async () => {
      seen.push(await statusNow());
      seen.push(await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: 'terminated' }));
    }
  });
  const res = await post(setupApp(), `/browsers/${publicId}/suspend`, workspaceId);
  assert.equal(res.status, 303);
  assert.deepEqual(seen, ['suspended', { data: false }]);
  assert.equal(await statusNow(), 'suspended');
});

test('a failed suspend keeps the browser running and says so', async () => {
  const workspaceId = await makeUser();
  const { publicId, statusNow } = await makeBrowser(workspaceId);
  fakeVms({ suspendBrowser: async () => Promise.reject(new Error('saving the VM state failed')) });
  const res = await post(setupApp(), `/browsers/${publicId}/suspend`, workspaceId);
  assert.equal(res.status, 400);
  assert.match(await res.text(), /Unable to suspend the browser/);
  assert.equal(await statusNow(), 'running');
});

test('POST /browsers/:browserId/suspend refuses a bad CSRF token and a browser that is not running', async () => {
  const workspaceId = await makeUser();
  const running = await makeBrowser(workspaceId);
  const suspended = await makeBrowser(workspaceId, { status: 'suspended' });
  const calls = fakeVms();
  const app = setupApp();
  assert.equal((await post(app, `/browsers/${running.publicId}/suspend`, workspaceId, { csrf: 'bogus' })).status, 403);
  const again = await post(app, `/browsers/${suspended.publicId}/suspend`, workspaceId);
  assert.equal(again.status, 409);
  assert.match(await again.text(), /not running, so it cannot be suspended/);
  assert.deepEqual(calls, []);
  assert.equal(await running.statusNow(), 'running');
});

test('POST /browsers/:browserId/resume resumes the VM, marks it running, and watches it again', async () => {
  const workspaceId = await makeUser();
  const { publicId, statusNow } = await makeBrowser(workspaceId, { status: 'suspended' });
  const calls = fakeVms();
  const res = await post(setupApp(), `/browsers/${publicId}/resume`, workspaceId);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), `/browsers/${publicId}`);
  assert.equal(await statusNow(), 'running');
  // The monitor asks for the CDP URL, which may have moved to a new port.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(names(calls), ['resumeBrowser', 'resolveCdpUrl', 'browserIsRunning']);
});

test('POST /browsers/:browserId/resume from htmx redirects to the browser page', async () => {
  const workspaceId = await makeUser();
  const { publicId, statusNow } = await makeBrowser(workspaceId, { status: 'suspended' });
  fakeVms();
  const res = await post(setupApp(), `/browsers/${publicId}/resume`, workspaceId, { htmx: true });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('hx-redirect'), `/browsers/${publicId}`);
  assert.equal(await statusNow(), 'running');
});

test('a failed resume keeps the browser suspended and shows the error on its page', async () => {
  const workspaceId = await makeUser();
  const { publicId, statusNow } = await makeBrowser(workspaceId, { status: 'suspended' });
  fakeVms({ resumeBrowser: async () => Promise.reject(new Error('Unable to resume chromium-Qabc12345')) });
  const res = await post(setupApp(), `/browsers/${publicId}/resume`, workspaceId);
  assert.equal(res.status, 400);
  const body = await res.text();
  assert.match(body, /role="alert" class="danger">Unable to resume the browser/);
  assert.match(body, /<strong>Status:<\/strong> suspended/);
  assert.equal(await statusNow(), 'suspended');
});

test('POST /browsers/:browserId/resume leaves a browser that is not suspended alone', async () => {
  const workspaceId = await makeUser();
  const { publicId } = await makeBrowser(workspaceId);
  const calls = fakeVms();
  const res = await post(setupApp(), `/browsers/${publicId}/resume`, workspaceId);
  assert.equal(res.status, 303);
  assert.deepEqual(calls, []);
});

test('only the creator, an Admin, or the Owner may suspend or resume a browser', async () => {
  await makeUser();
  const owner = await findOrCreateUser({ email: 'owner@example.com' });
  const creator = await findOrCreateUser({ email: 'creator@example.com' });
  const workspace = await createWorkspace({ name: 'Acme Corp', ownerId: owner.data.id });
  const workspaceId = workspace.data.workspaceId;
  await createCollaborator({
    workspaceId,
    userId,
    email: 'user@example.com',
    role: 'User',
    workspaceName: 'Acme Corp'
  });
  const running = await makeBrowser(workspaceId, { creatorId: creator.data.id });
  const suspended = await makeBrowser(workspaceId, { creatorId: creator.data.id, status: 'suspended' });
  const calls = fakeVms();
  const app = setupApp();
  const withWorkspace = () =>
    `session=${createSessionCookie({ publicId: userPublicId, email: 'user@example.com', issuedAt: Date.now(), activeWorkspaceId: workspaceId })}; csrf_id=${'a'.repeat(32)}`;
  const request = (path, method = 'POST') =>
    app.request(path, {
      method,
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'cookie': withWorkspace() },
      body:
        method === 'POST' ? new URLSearchParams({ workspace: workspaceId, csrf: csrfToken() }).toString() : undefined
    });
  const forbidden = await request(`/browsers/${running.publicId}/suspend`, 'GET');
  assert.equal(forbidden.status, 403);
  assert.match(await forbidden.text(), /<h1>Access denied<\/h1>/);
  assert.equal((await request(`/browsers/${running.publicId}/suspend`)).status, 403);
  assert.equal((await request(`/browsers/${suspended.publicId}/resume`)).status, 403);
  assert.deepEqual(calls, []);
  // Nor do they see the controls.
  const page = await (await request(`/browsers/${running.publicId}`, 'GET')).text();
  assert.doesNotMatch(page, />Suspend</);
  const suspendedPage = await (await request(`/browsers/${suspended.publicId}`, 'GET')).text();
  assert.doesNotMatch(suspendedPage, /\/terminate"/);
});

test("a running browser's page offers Suspend and Terminate", async () => {
  const workspaceId = await makeUser();
  const { publicId } = await makeBrowser(workspaceId);
  // The page lists the browser's tabs over CDP; none here.
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response('[]', { headers: { 'content-type': 'application/json' } });
  fakeVms({ resolveCdpUrl: async () => 'ws://127.0.0.1:9/devtools/browser/x' });
  try {
    const body = await (await setupApp().request(`/browsers/${publicId}`, { headers: { cookie: cookie() } })).text();
    assert.match(body, new RegExp(`href="/browsers/${publicId}/suspend" class="btn-secondary">Suspend`));
    assert.match(body, new RegExp(`href="/browsers/${publicId}/terminate" class="btn-danger">Terminate`));
    assert.doesNotMatch(body, />Resume</);
  } finally {
    globalThis.fetch = original;
  }
});

test("a suspended browser's page says so, and offers Resume and Terminate", async () => {
  const workspaceId = await makeUser();
  const { publicId } = await makeBrowser(workspaceId, { status: 'suspended' });
  const body = await (await setupApp().request(`/browsers/${publicId}`, { headers: { cookie: cookie() } })).text();
  assert.match(body, /<strong>Status:<\/strong> suspended/);
  assert.match(body, /This browser is suspended/);
  assert.match(body, new RegExp(`action="/browsers/${publicId}/resume"`));
  assert.match(body, /<button type="submit" class="btn-primary">Resume</);
  assert.match(body, new RegExp(`hx-post="/browsers/${publicId}/resume"`));
  assert.match(body, /class="busy-message" role="status">Resuming\.\.\.</);
  assert.doesNotMatch(body, />Suspend</);
  // No connection details while it cannot be reached.
  assert.doesNotMatch(body, /class="instruction-block"/);
  // Resume leads the details column, in its own panel; the sidebar keeps only
  // the status and Terminate.
  const panel = body.match(/<section id="suspended-panel" class="browser-panel">([\s\S]*?)<\/section>/);
  assert.ok(panel, 'the suspended panel');
  assert.match(panel[1], /<button type="submit" class="btn-primary">Resume</);
  assert.match(panel[1], /This browser is suspended/);
  assert.match(panel[1], /Until then, remote access is\s+unavailable\./);
  assert.match(
    body,
    new RegExp(
      `<div id="browser-actions" class="browser-actions">\\s*<a href="/browsers/${publicId}/terminate" class="btn-danger">Terminate</a>\\s*</div>`
    )
  );
  // No pictures were kept, so a paused box holds the previews' place.
  assert.match(body, /class="browser-preview-placeholder browser-preview-paused"/);
  // Under it, what comes back on resume, dimmed and out of reach.
  assert.match(
    body,
    /<div class="browser-panels-disabled" inert>\s*<section id="playground-panel" class="browser-panel hidden" aria-label="Playground">/
  );
  assert.match(body, /<textarea\s+id="playground-editor"[^>]*>\s*await page\.goto/);
  assert.doesNotMatch(body, /id="playground"/, 'no editor for playground.js to start');
  assert.match(body, /<section\s+id="coding-panel-disabled"\s+class="browser-panel"\s+data-copy-value=""\s*>/);
  assert.match(body, /<button type="button" class="btn-primary" disabled>Copy instructions<\/button>/);
  // Nothing that would connect to the browser.
  const info = body.slice(body.indexOf('id="browser-connection-info"'), body.indexOf('id="browser-sidebar"'));
  assert.doesNotMatch(info, /instruction-content|connectOverCDP|\/cdp\/|code-copy-button/);
  assert.ok(body.indexOf('id="suspended-panel"') < body.indexOf('id="playground-panel"'), 'Resume leads');
});

test("a suspended browser's page shows each page as it was when suspended", async () => {
  const workspaceId = await makeUser();
  const { publicId } = await makeBrowser(workspaceId, { status: 'suspended' });
  fakeVms({
    listSuspendedPreviews: async () => [
      { pageId: 'page0', title: 'First', url: 'https://example.com/0' },
      { pageId: 'page1', title: '', url: 'https://example.com/1' }
    ],
    readSuspendedPreview: async (browserId, pageId) => (pageId === 'page0' ? Buffer.from('jpeg of page0') : null)
  });
  const app = setupApp();
  for (const path of [`/browsers/${publicId}`, `/browsers/${publicId}/status?shown=suspended`]) {
    const body = await (await app.request(path, { headers: { cookie: cookie() } })).text();
    // Dimmed and labelled, and not links: the pages open once it resumes.
    assert.match(
      body,
      new RegExp(
        `<figure class="browser-suspended-preview">\\s*<img\\s+class="browser-screenshot"\\s+id="screenshot-page0"\\s+src="/browsers/${publicId}/pages/page0/suspended"\\s+alt="First in calm-otter, as it was when suspended"`
      ),
      path
    );
    assert.match(body, /alt="https:\/\/example\.com\/1 in calm-otter, as it was when suspended"/, path);
    assert.match(body, /<figcaption class="browser-suspended-label">Suspended<\/figcaption>/, path);
    assert.doesNotMatch(body, /page-preview-link/, path);
    assert.doesNotMatch(body, /browser-preview-paused/, path);
  }
  const image = await app.request(`/browsers/${publicId}/pages/page0/suspended`, { headers: { cookie: cookie() } });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/jpeg');
  assert.equal(await image.text(), 'jpeg of page0');
  const missing = await app.request(`/browsers/${publicId}/pages/page1/suspended`, { headers: { cookie: cookie() } });
  assert.equal(missing.status, 404);
});

test("a suspended browser's thumbnail is a picture saved in its VM dir, never a capture", async () => {
  const workspaceId = await makeUser();
  const { publicId } = await makeBrowser(workspaceId, { status: 'suspended' });
  screenshotCache.screenshots = new Map();
  screenshotCache.firstPages = new Map();
  const calls = fakeVms({
    readAnySavedScreenshot: async (browserId) => {
      calls.push({ name: 'readAnySavedScreenshot', args: browserId });
      return { pageId: 'page0', data: Buffer.from('saved jpeg'), timestamp: 1000 };
    }
  });
  const app = setupApp();
  for (let read = 0; read < 2; read += 1) {
    const image = await app.request(`/browsers/${publicId}/view`, { headers: { cookie: cookie() } });
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/jpeg');
    assert.equal(await image.text(), 'saved jpeg');
  }
  assert.equal(names(calls).filter((name) => name === 'readAnySavedScreenshot').length, 1, 'then kept in memory');
  assert.equal(screenshotCache.screenshots.get('Qabc12345:page0').data.toString(), 'saved jpeg');
  assert.ok(!names(calls).includes('resolveCdpUrl'), 'a suspended VM is never dialed');

  // The last live frame of the first page, still in memory, needs no disk.
  screenshotCache.screenshots.set('Qabc12345:page0', {
    browserId: 'Qabc12345',
    pageId: 'page0',
    data: Buffer.from('live jpeg'),
    timestamp: Date.now()
  });
  const live = await app.request(`/browsers/${publicId}/view`, { headers: { cookie: cookie() } });
  assert.equal(await live.text(), 'live jpeg');

  screenshotCache.screenshots = new Map();
  screenshotCache.firstPages = new Map();
  fakeVms({ readAnySavedScreenshot: async () => null });
  const none = await app.request(`/browsers/${publicId}/view`, { headers: { cookie: cookie() } });
  assert.equal(none.headers.get('content-type'), 'image/png', 'the placeholder');
});

const startCdpBrowser = async (t, urls) => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  t.after(() => {
    server.clients.forEach((client) => client.terminate());
    server.close();
  });
  server.on('connection', (socket) =>
    socket.on('message', (raw) => {
      const { id, method } = JSON.parse(raw);
      const results = {
        'Browser.getVersion': { product: 'Chrome/156.0.8078.129' },
        'Target.getTargets': { targetInfos: urls.map((url, n) => ({ type: 'page', targetId: `page${n}`, url })) }
      };
      socket.send(JSON.stringify({ id, result: results[method] ?? {} }));
    })
  );
  return `ws://127.0.0.1:${server.address().port}`;
};

const updatesOfSuspend = async ({ workspaceId, cdpUrl, allowUpdate, isOutdated = true }) => {
  const { browserInstanceId } = await makeBrowser(workspaceId);
  const updates = [];
  fakeVms({
    resolveCdpUrl: async () => cdpUrl,
    hasNewerBrowser: () => isOutdated,
    updateSuspendedBrowser: (browserId, running) => {
      updates.push({ browserId, ...running });
      return new Promise(() => {});
    }
  });
  const browser = (await getBrowserInstance({ workspaceId, browserInstanceId })).data;
  assert.deepEqual(await suspendBrowserInstance({ workspaceId, browser, allowUpdate }), { data: true });
  return updates;
};

const withoutPreviews = (t) => {
  const { listPages } = screenshotCache;
  screenshotCache.listPages = async () => ({ data: [] });
  t.after(() => {
    screenshotCache.listPages = listPages;
  });
};

const UPDATE = { browserId: 'Qabc12345', app: 'chromium', version: '156.0.8078.129' };

test('a suspend updates an idle browser only when the caller allows it', async (t) => {
  withoutPreviews(t);
  const workspaceId = await makeUser();
  const cdpUrl = await startCdpBrowser(t, ['about:blank', 'https://example.com/', 'about:blank']);
  assert.deepEqual(await updatesOfSuspend({ workspaceId, cdpUrl, allowUpdate: true }), [UPDATE]);
  assert.deepEqual(await updatesOfSuspend({ workspaceId, cdpUrl }), []);
});

test('a suspend does not update a browser when the host has no newer version', async (t) => {
  withoutPreviews(t);
  const workspaceId = await makeUser();
  const cdpUrl = await startCdpBrowser(t, ['https://example.com/']);
  assert.deepEqual(await updatesOfSuspend({ workspaceId, cdpUrl, allowUpdate: true, isOutdated: false }), []);
});

test('a suspend does not update a browser with several pages open, or one that does not answer', async (t) => {
  withoutPreviews(t);
  const workspaceId = await makeUser();
  const busy = await startCdpBrowser(t, ['https://example.com/', 'https://example.org/']);
  assert.deepEqual(await updatesOfSuspend({ workspaceId, cdpUrl: busy, allowUpdate: true }), []);
  assert.deepEqual(await updatesOfSuspend({ workspaceId, cdpUrl: null, allowUpdate: true }), []);
});

test('a suspend does not update a browser that an MCP client uses', async (t) => {
  withoutPreviews(t);
  const workspaceId = await makeUser();
  const cdpUrl = await startCdpBrowser(t, ['https://example.com/']);
  setPageConnector(async () => ({ call: async () => ({ content: [] }), close: async () => {} }));
  t.after(async () => {
    await closePageSessions();
    setPageConnector(connectPlaywright);
  });
  fakeVms({ resolveCdpUrl: async () => cdpUrl });
  await callPageTool({ vmId: 'Qabc12345', name: 'browser_snapshot', args: {} });
  assert.deepEqual(await updatesOfSuspend({ workspaceId, cdpUrl, allowUpdate: true }), []);
  await closePageSessions();
  assert.deepEqual(await updatesOfSuspend({ workspaceId, cdpUrl, allowUpdate: true }), [UPDATE]);
});
