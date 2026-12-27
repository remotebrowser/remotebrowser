import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { createSessionCookie } = await import('../auth/session.js');
const { routes } = await import('./dashboard.js');
const { findOrCreateUser } = await import('../models/users.js');
const { createWorkspace, createCollaborator, ensurePersonalWorkspace } = await import('../models/workspaces.js');
const { launchBrowserInstance, updateBrowserInstanceStatus, recordProvisionedBrowser } =
  await import('../models/browsers.js');
const { createApiKey } = await import('../models/apikeys.js');
const { recordNetworkUsage } = await import('../models/network-usage.js');
const { createDeviceAuthorization, decideDeviceAuthorization, pollDeviceAuthorization } =
  await import('../models/cli.js');

const setupApp = () => {
  const app = new Hono();
  app.route('/', routes);
  return app;
};

let userId;
let userPublicId;

const sessionCookie = (activeWorkspaceId) =>
  `session=${createSessionCookie({
    publicId: userPublicId,
    email: 'user@example.com',
    issuedAt: Date.now(),
    ...(activeWorkspaceId ? { activeWorkspaceId } : {})
  })}`;

// Seeds the signed-in user and its personal workspace, and returns the
// generated workspace id (requireUser would otherwise build it lazily on the
// first request, but several tests need the id upfront).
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

const makeSharedWorkspace = async ({ workspaceId, role = 'User' } = {}) => {
  await createWorkspace({ name: 'Acme Corp', ownerId: userId, workspaceId });
  await createCollaborator({
    workspaceId,
    userId,
    email: 'user@example.com',
    role,
    workspaceName: 'Acme Corp'
  });
};

const htmxConfig = (body) => {
  const content = body.match(/<meta name="htmx-config" content="([^"]*)"/)[1];
  return JSON.parse(content.replaceAll('&quot;', '"').replaceAll('&amp;', '&'));
};

test('a page that does not set the htmx config gets the default, which is valid JSON with indicator styles off', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  userId = created.data.id;
  userPublicId = created.data.publicId;
  const res = await setupApp().request('/', { headers: { cookie: sessionCookie() } });
  assert.deepEqual(htmxConfig(await res.text()), { includeIndicatorStyles: false });
});

test('GET / redirects an anonymous visitor to /signin', async () => {
  const res = await setupApp().request('/');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin');
});

test('GET / builds a workspace for an account that has none yet, then renders it', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  userId = created.data.id;
  userPublicId = created.data.publicId;
  const res = await setupApp().request('/', { headers: { cookie: sessionCookie() } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /<h3>No browsers yet<\/h3>/);
});

test("GET / renders the visitor's own workspace, with no roster to manage", async () => {
  await makeUser();
  const res = await setupApp().request('/', { headers: { cookie: sessionCookie() } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, />user@example\.com</);
  assert.match(body, /href="\/browsers\/launch"/);
  assert.doesNotMatch(body, /Workspace Management/);
  assert.doesNotMatch(body, /href="\/workspace"/);
  const topnav = body.match(/<nav class="topnav" aria-label="Main">[\s\S]*?<\/nav>/)[0];
  assert.doesNotMatch(topnav, /workspace-switcher/, 'the top bar holds only the brand and the account');
  const trail = body.match(/<nav class="breadcrumbs" aria-label="Breadcrumb">[\s\S]*?<\/nav>/)?.[0] ?? '';
  assert.match(
    trail,
    /<a href="\/" class="workspace-switcher-name">Personal workspace<\/a>\s*<input\s+type="checkbox"\s+id="workspace-switcher-toggle"\s+class="workspace-switcher-toggle-input"\s+role="button"\s+aria-haspopup="true"\s+aria-expanded="false"\s+aria-label="Switch workspace"\s*\/>\s*<label for="workspace-switcher-toggle" class="workspace-switcher-trigger"/
  );
  assert.match(body, /class="workspace-switcher-item">New workspace</);
  assert.match(body, /<h3>No browsers yet<\/h3>/);
  assert.doesNotMatch(body, /all-browsers-link/, 'nothing to view, when there are no browsers at all');
});

// A stale active workspace heals to / without looping (via the user pointer).
test('GET / heals a stale active workspace rather than 404ing', async () => {
  await makeUser();
  const res = await setupApp().request('/', { headers: { cookie: sessionCookie(3333) } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
});

// Re-renders the page server-side each tick, so tabs see fresh status.
test('GET / polls itself every few seconds to pick up a status change', async () => {
  await makeUser();
  const res = await setupApp().request('/', { headers: { cookie: sessionCookie() } });
  const body = await res.text();
  assert.match(body, /<script src="\/htmx\.min\.js"><\/script>/);
  assert.match(
    body,
    /<main\s+hx-get="\/"\s+hx-trigger="every 3s"\s+hx-select="main"\s+hx-swap="outerHTML"\s+hx-headers='\{"X-Workspace-Id": "\d+"\}'\s*>/
  );
});

// Deleting a personal workspace while the Users pointer still named it, then
// watching the dashboard self-heal, cannot be set up anymore: the FK from
// users.personal_workspace_id to workspaces forbids deleting a workspace a
// user still points at, and forbids pointing at one that does not exist. The
// repair codepath itself (src/models/browsers.js's ensureWorkspaceForRepair)
// is still covered directly in src/models/browsers_tests.js.

test('GET / renders a dashboard scoped to the active shared workspace, with unprefixed links and its browser grid', async () => {
  await makeUser();
  await makeSharedWorkspace({ workspaceId: 2222 });
  const launched = await launchBrowserInstance({
    workspaceId: 2222,
    userId,
    browserName: 'calm-otter',
    browserDescription: ''
  });

  const res = await setupApp().request('/', { headers: { cookie: sessionCookie(2222) } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Acme Corp/);
  assert.match(
    body,
    new RegExp(
      `<div class="dashboard-browser-grid">\\s*<a class="dashboard-browser-card" href="/browsers/${launched.data.publicId}" id="browser-card-${launched.data.publicId}">\\s*<span class="dashboard-browser-card-top">\\s*<span class="dashboard-browser-card-name" title="calm-otter">calm-otter</span>\\s*<span class="browser-status" data-status="starting">starting</span>\\s*</span>\\s*<span class="dashboard-browser-starting">\\s*<span class="dashboard-browser-starting-label">Starting…</span>\\s*</span>`
    )
  );
  assert.match(body, /<script nonce="[^"]+">\s*\/\/ A poll's swap recreates each screenshot/);
  assert.match(
    body,
    /<h2 id="dashboard-browsers-title">\s*Browsers\s*<span class="dashboard-count">1<\/span>\s*<\/h2>/,
    'the title counts every browser'
  );
  assert.match(body, /<a href="\/browsers" id="all-browsers-link">View all<\/a>/);
  assert.doesNotMatch(body, /dashboard-browser-more/, 'every browser fits, so there is no "more" tile');
  assert.match(body, /href="\/workspace"/);
  assert.match(body, /class="workspace-switcher-name">Acme Corp</);
  assert.match(
    body,
    /<a href="\/" class="workspace-switcher-item workspace-switcher-active" aria-current="true">Acme Corp<\/a>/,
    'the current workspace goes to its dashboard'
  );
  assert.match(body, /class="workspace-switcher-item">Personal workspace</);
});

test('GET / shows only starting or running browsers in its table', async () => {
  const workspaceId = await makeUser();
  const launchAs = (browserName) => launchBrowserInstance({ workspaceId, userId, browserName, browserDescription: '' });
  const setStatus = (browserInstanceId, toStatus) =>
    updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus });

  const running = await launchAs('calm-otter');
  await setStatus(running.data.browserInstanceId, 'running');

  await launchAs('brave-fox'); // left 'starting'

  const errored = await launchAs('quiet-owl');
  await setStatus(errored.data.browserInstanceId, 'error');

  const terminated = await launchAs('gone-lynx');
  await setStatus(terminated.data.browserInstanceId, 'terminated');

  const res = await setupApp().request('/', { headers: { cookie: sessionCookie() } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /calm-otter/, 'running belongs on the dashboard');
  assert.match(body, /brave-fox/, 'starting belongs on the dashboard');
  assert.doesNotMatch(body, /quiet-owl/, 'error does not belong on the dashboard');
  assert.doesNotMatch(body, /gone-lynx/, 'terminated does not belong on the dashboard');
  assert.match(body, /<span class="dashboard-count">4<\/span>/, 'the count still has all four');
  assert.match(body, /<a href="\/browsers" id="all-browsers-link">View all<\/a>/);
});

test('GET / shows a running browser with its live thumbnail, not the grey placeholder', async () => {
  const workspaceId = await makeUser();
  const launched = await launchBrowserInstance({
    workspaceId,
    userId,
    browserName: 'calm-otter',
    browserDescription: ''
  });
  const { browserInstanceId, publicId } = launched.data;
  await recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId: 'Qabc12345', userId });
  await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: 'running' });

  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  assert.match(
    body,
    new RegExp(
      `<img\\s+class="browser-screenshot"\\s+id="screenshot-${publicId}"\\s+src="/browsers/${publicId}/view\\?t=\\d+"`
    )
  );
  assert.doesNotMatch(body, /browser-preview-placeholder/);
});

test('GET / shows the 5 newest live browsers and a "+3 more" tile when 8 do not fit', async () => {
  const workspaceId = await makeUser();
  for (let i = 1; i <= 8; i++) {
    await launchBrowserInstance({ workspaceId, userId, browserName: `browser-${i}`, browserDescription: '' });
  }

  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  assert.equal(body.match(/class="dashboard-browser-card"/g).length, 5);
  assert.match(body, /browser-8/, 'the newest is shown');
  assert.doesNotMatch(body, /title="browser-3"/, 'the oldest three are left for the full list');
  assert.match(
    body,
    /<a class="dashboard-browser-more" href="\/browsers">\s*<span class="dashboard-browser-more-count">\+3 more<\/span>\s*<span class="dashboard-browser-more-link">View all →<\/span>\s*<\/a>\s*<\/div>/,
    'the last slot of the grid'
  );
  assert.match(body, /<span class="dashboard-count">8<\/span>/);
});

test('GET / shows 6 live browsers without a "more" tile', async () => {
  const workspaceId = await makeUser();
  for (let i = 1; i <= 6; i++) {
    await launchBrowserInstance({ workspaceId, userId, browserName: `browser-${i}`, browserDescription: '' });
  }

  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  assert.equal(body.match(/class="dashboard-browser-card"/g).length, 6);
  assert.doesNotMatch(body, /dashboard-browser-more/);
});

test('GET / marks the parts a phone leaves out: the email, and "a browser" on Launch', async () => {
  const workspaceId = await makeUser();
  await launchBrowserInstance({ workspaceId, userId, browserName: 'calm-otter', browserDescription: '' });

  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  assert.match(body, /<span class="topnav-email">user@example\.com<\/span>/);
  assert.match(
    body,
    /<a href="\/browsers\/launch" class="btn-primary" id="launch-browser-link"\s*>Launch<span class="launch-browser-extra"> a browser<\/span><\/a\s*>/
  );
});

// Zero active browsers differs from zero total; still show the "all" link.
test('GET / still offers "View all" when every browser has been filtered out of the grid', async () => {
  const workspaceId = await makeUser();
  const launched = await launchBrowserInstance({
    workspaceId,
    userId,
    browserName: 'quiet-owl',
    browserDescription: ''
  });
  await updateBrowserInstanceStatus({
    workspaceId,
    browserInstanceId: launched.data.browserInstanceId,
    toStatus: 'terminated'
  });

  const res = await setupApp().request('/', { headers: { cookie: sessionCookie() } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /<h3>No browsers yet<\/h3>/);
  assert.match(body, /<a href="\/browsers" id="all-browsers-link">View all<\/a>/);
});

test('GET / shows a new workspace only the browsers empty state, with the client guides under Launch', async () => {
  await makeUser();
  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  assert.match(body, /<h2 id="dashboard-browsers-title">\s*Browsers\s*<\/h2>/);
  assert.match(
    body,
    /<div class="dashboard-empty">[\s\S]*<h3>No browsers yet<\/h3>\s*<p>Launch one to watch it live and drive it from your code\.<\/p>\s*<a href="\/browsers\/launch" class="btn-primary" id="launch-browser-link">Launch a browser<\/a>/
  );
  assert.equal(body.match(/id="launch-browser-link"/g).length, 1, 'one launch button, in the empty state');
  assert.match(
    body,
    /<p class="dashboard-empty-hint">\s*Or drive it from your tools:\s*<a href="https:\/\/remotebrowser.ai\/cli\/" id="cli-docs-link">CLI guide →<\/a>\s*<a href="https:\/\/remotebrowser.ai\/mcp\/" id="mcp-docs-link">MCP guide →<\/a>\s*<\/p>/
  );
  assert.doesNotMatch(body, /dashboard-clients-title/, 'no clients panel until there is something to show');
  assert.match(
    body,
    /<h2 id="dashboard-api-keys-title">API keys<\/h2>\s*<p>You have no API keys\.<\/p>\s*<div class="dashboard-card-actions">\s*<a href="\/api-keys\/generate" class="btn-secondary" id="new-api-key-link">New API key<\/a\s*>/
  );
  assert.doesNotMatch(body, /<a href="\/api-keys"[ >]/);
});

test('GET / shows a compact clients row once the workspace has a browser but no client', async () => {
  const workspaceId = await makeUser();
  await launchBrowserInstance({ workspaceId, userId, browserName: 'calm-otter', browserDescription: '' });
  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  assert.match(body, /<h2 id="dashboard-clients-title">Connected clients<\/h2>/);
  assert.match(
    body,
    /<div class="dashboard-clients-empty">\s*<p><strong>No clients connected<\/strong><br \/>Log in with the CLI, or connect an AI agent over MCP\.<\/p>\s*<div class="dashboard-clients-empty-links">\s*<a href="https:\/\/remotebrowser.ai\/cli\/" id="cli-docs-link">CLI guide →<\/a>\s*<a href="https:\/\/remotebrowser.ai\/mcp\/" id="mcp-docs-link">MCP guide →<\/a>/
  );
  assert.doesNotMatch(body, /dashboard-empty-hint/);
});

const connectCli = async ({ workspaceId, userId: owner, deviceName }) => {
  const started = await createDeviceAuthorization({ deviceName });
  await decideDeviceAuthorization({ userCode: started.data.userCode, approve: true, userId: owner, workspaceId });
  await pollDeviceAuthorization({ deviceCode: started.data.deviceCode });
};

test('GET / lists the clients with who connected them, when they were last used and when they expire', async () => {
  await makeUser();
  await makeSharedWorkspace({ workspaceId: 4444, role: 'Admin' });
  await connectCli({ workspaceId: 4444, userId, deviceName: 'laptop' });
  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie(4444) } })).text();
  assert.match(body, /<h2 id="dashboard-clients-title">Connected clients<\/h2>/);
  assert.match(
    body,
    /<th role="columnheader">Name<\/th>\s*<th role="columnheader">Created by<\/th>\s*<th role="columnheader">Last used<\/th>\s*<th role="columnheader">Expires<\/th>/
  );
  assert.match(body, /<td role="cell" data-label="Created by">you<\/td>/, 'your own client says you, not your email');
  assert.match(body, /<td role="cell" data-label="Last used">\s*Never\s*<\/td>/);
  assert.match(
    body,
    /<td role="cell" data-label="Expires">\s*<time datetime="[^"]+" title="[^"]+"\s*>in 30 days<\/time\s*>/
  );
  assert.doesNotMatch(body, /dashboard-clients-empty|dashboard-empty-hint/);
});

test('GET / leaves out Created by for someone who sees only their own clients', async () => {
  await makeUser();
  await makeSharedWorkspace({ workspaceId: 4444, role: 'User' });
  await connectCli({ workspaceId: 4444, userId, deviceName: 'laptop' });
  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie(4444) } })).text();
  assert.match(
    body,
    /<th role="columnheader">Name<\/th>\s*<th role="columnheader">Last used<\/th>\s*<th role="columnheader">Expires<\/th>/
  );
  assert.doesNotMatch(body, /Created by/);
});

test("GET / counts the caller's valid API keys in the active workspace, and links to them", async () => {
  const workspaceId = await makeUser();
  await makeSharedWorkspace({ workspaceId: 3333 });
  const live = await createApiKey({ workspaceId, userId, name: 'ci-runner', expiration: '30d' });
  await createApiKey({ workspaceId, userId, name: 'nightly', expiration: '1d' });
  await createApiKey({
    workspaceId,
    userId,
    name: 'old-laptop',
    expiration: '1h',
    now: Date.now() - 2 * 60 * 60 * 1000
  });
  await createApiKey({ workspaceId: 3333, userId, name: 'acme-only', expiration: '1d' });

  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  // Two: the expired key and the one in another workspace do not count.
  assert.match(
    body,
    /<p>\s*You have\s*<a href="\/api-keys" id="api-keys-link"\s*>2 API keys<\/a\s*>\.\s*<\/p>\s*<div class="dashboard-card-actions">\s*<a href="\/api-keys\/generate" class="btn-secondary" id="new-api-key-link">New API key<\/a\s*>/
  );
  // A count only: no list, and never the key.
  assert.doesNotMatch(body, /ci-runner|api-keys-table|Show all API keys/);
  assert.ok(!body.includes(live.data.apiKey));
});

test("GET / shows the last 24 hours of the workspace's network usage, with a link to /usage", async () => {
  const workspaceId = await makeUser();
  const launched = await launchBrowserInstance({ workspaceId, userId, browserName: 'Busy' });
  const browserInstanceId = launched.data.browserInstanceId;
  await recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId: 'vm-busy', userId });
  await recordNetworkUsage({ internalBrowserId: 'vm-busy', rx: 1_500_000, tx: 2_000, timestamp: Date.now() });

  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  assert.match(body, /<a href="\/usage" id="usage-link">View details →<\/a>/);
  assert.match(body, /<p class="dashboard-usage-window">Last 24 hours<\/p>/);
  assert.match(body, /Received<\/dt>\s*<dd>1.5 MB<\/dd>/);
  assert.match(body, /Sent<\/dt>\s*<dd>2 kB<\/dd>/);
  // Received is the bigger, so its bar is full; sent is a sliver, but still seen.
  assert.match(
    body,
    /dashboard-usage-bar-rx">\s*<svg[^>]*>\s*<rect width="100" height="6" \/>\s*<rect width="100" height="6" \/>/
  );
  assert.match(
    body,
    /dashboard-usage-bar-tx">\s*<svg[^>]*>\s*<rect width="100" height="6" \/>\s*<rect width="1" height="6" \/>/
  );
});

test('GET / animates the usage bars on the first load, not on each refresh', async () => {
  const workspaceId = await makeUser();
  const first = await setupApp().request('/', { headers: { cookie: sessionCookie() } });
  assert.equal(first.headers.get('vary'), 'HX-Request');
  assert.match(await first.text(), /dashboard-usage-grow/);
  const refresh = await setupApp().request('/', {
    headers: { 'cookie': sessionCookie(), 'HX-Request': 'true', 'X-Workspace-Id': String(workspaceId) }
  });
  const body = await refresh.text();
  assert.match(body, /dashboard-usage-stats/);
  assert.doesNotMatch(body, /dashboard-usage-grow/);
});

test('GET / says "1 API key" for a single key', async () => {
  const workspaceId = await makeUser();
  await createApiKey({ workspaceId, userId, name: 'only', expiration: '1d' });
  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  assert.match(body, /<p>\s*You have\s*<a href="\/api-keys" id="api-keys-link"\s*>1 API key<\/a\s*>\.\s*<\/p>/);
});

// Otherwise an Admin with no keys of their own would have no way to the list of
// everyone's keys, to revoke one.
test('GET / offers Manage API keys to an Admin of a shared workspace with no keys of their own', async () => {
  await makeUser();
  await makeSharedWorkspace({ workspaceId: 3333, role: 'Admin' });
  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie(3333) } })).text();
  assert.match(
    body,
    /id="new-api-key-link">New API key<\/a\s*>\s*<a href="\/api-keys" class="btn-secondary" id="manage-api-keys-link">Manage API keys<\/a\s*>/
  );
});

test('GET / leaves out Manage API keys for a User, for an Admin with keys, and in a personal workspace', async () => {
  await makeUser();
  // Personal workspace: no other members.
  let body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  assert.doesNotMatch(body, /Manage API keys/);

  await makeSharedWorkspace({ workspaceId: 3333, role: 'User' });
  body = await (await setupApp().request('/', { headers: { cookie: sessionCookie(3333) } })).text();
  assert.doesNotMatch(body, /Manage API keys/);

  await makeSharedWorkspace({ workspaceId: 4444, role: 'Admin' });
  await createApiKey({ workspaceId: 4444, userId, name: 'mine', expiration: '1d' });
  body = await (await setupApp().request('/', { headers: { cookie: sessionCookie(4444) } })).text();
  assert.doesNotMatch(body, /Manage API keys/, 'the count already links there');
  assert.match(body, /<a href="\/api-keys" id="api-keys-link"\s*>1 API key<\/a\s*>/);
});

test('GET / hides New API key once a personal workspace has 10 keys, and offers it below that', async () => {
  const workspaceId = await makeUser();
  for (let i = 0; i < 9; i += 1) {
    await createApiKey({ workspaceId, userId, name: `key-${i}`, expiration: '1d' });
  }
  let body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  assert.match(body, /class="btn-secondary" id="new-api-key-link">New API key<\/a\s*>/);
  assert.doesNotMatch(body, /api-key-limit-note/);

  await createApiKey({ workspaceId, userId, name: 'key-9', expiration: '1d' });
  body = await (await setupApp().request('/', { headers: { cookie: sessionCookie() } })).text();
  assert.match(body, /<a href="\/api-keys" id="api-keys-link"\s*>10 API keys<\/a\s*>/);
  assert.doesNotMatch(body, /New API key/);
  assert.match(body, /<span class="api-key-limit-note">You've reached the limit\.<\/span>/);
});

test('GET / hides New API key once a member has 5 keys in a shared workspace', async () => {
  await makeUser();
  await makeSharedWorkspace({ workspaceId: 3333 });
  for (let i = 0; i < 5; i += 1) {
    await createApiKey({ workspaceId: 3333, userId, name: `key-${i}`, expiration: '1d' });
  }
  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie(3333) } })).text();
  assert.match(body, /<a href="\/api-keys" id="api-keys-link"\s*>5 API keys<\/a\s*>/);
  assert.doesNotMatch(body, /New API key/);
  assert.match(body, /You've reached the limit\./);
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

test('GET / gives every link in the polled <main> a stable id, so focus survives the poll', async () => {
  await makeUser();
  await makeSharedWorkspace({ workspaceId: 4444, role: 'Admin' });
  const launched = await launchBrowserInstance({ workspaceId: 4444, userId, browserName: 'calm-otter' });
  await createApiKey({ workspaceId: 4444, userId, name: 'ci-runner', expiration: '30d' });
  const started = await createDeviceAuthorization({ deviceName: 'laptop' });
  await decideDeviceAuthorization({ userCode: started.data.userCode, approve: true, userId, workspaceId: 4444 });
  await pollDeviceAuthorization({ deviceCode: started.data.deviceCode });

  const body = await (await setupApp().request('/', { headers: { cookie: sessionCookie(4444) } })).text();
  assert.match(body, new RegExp(`id="browser-card-${launched.data.publicId}"`));
  assert.match(body, /href="\/cli\/[^"]+" id="cli-session-link-/);
  assertFocusablesKeepIds(body.match(/<main[\s\S]*<\/main>/)[0]);
});
