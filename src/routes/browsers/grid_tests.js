import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { createSessionCookie } = await import('../../auth/session.js');
const { routes, GRID_PAGE_SIZE } = await import('./grid.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { ensurePersonalWorkspace } = await import('../../models/workspaces.js');
const { launchBrowserInstance, recordProvisionedBrowser, updateBrowserInstanceStatus } =
  await import('../../models/browsers.js');
const { getDatabase } = await import('../../db/database.js');
const { resetDatabase } = await import('../../db/test-database.js');

test.afterEach(async () => resetDatabase());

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

const signInWithBrowsers = async (batches) => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const workspace = await ensurePersonalWorkspace({
    userId: created.data.id,
    email: 'user@example.com',
    personalWorkspaceId: null
  });
  for (const [prefix, status, count] of batches) {
    await (
      await getDatabase()
    ).query(
      `INSERT INTO browser_instances (workspace_id, user_id, browser_name, status, public_id, os)
       SELECT $1, $2, $3 || g, $4, 'B' || $3 || g, 'debian-13' FROM generate_series(1, $5) g`,
      [workspace.data.workspaceId, created.data.id, prefix, status, count]
    );
  }
  const cookie = createSessionCookie({
    publicId: created.data.publicId,
    email: 'user@example.com',
    issuedAt: Date.now()
  });
  return (path) => setupApp().request(path, { headers: { cookie: `session=${cookie}` } });
};

const cardNames = (body) => [...body.matchAll(/class="browser-grid-name" title="([^"]+)"/g)].map((m) => m[1]);

const pageLink = (body, id) => body.match(new RegExp(`href="([^"]+)" id="${id}"`))?.[1].replaceAll('&amp;', '&');

test('GET /browsers/grid shows only the newest page of browsers, with a link to the next page', async () => {
  const get = await signInWithBrowsers([['b', 'suspended', GRID_PAGE_SIZE + 10]]);
  const body = await (await get('/browsers/grid')).text();
  const names = cardNames(body);
  assert.equal(names.length, GRID_PAGE_SIZE);
  assert.equal(names[0], `b${GRID_PAGE_SIZE + 10}`);
  assert.ok(pageLink(body, 'browser-grid-older'));
  assert.equal(pageLink(body, 'browser-grid-newer'), undefined);
});

test('GET /browsers/grid follows Next to the older browsers and Previous back', async () => {
  const get = await signInWithBrowsers([['b', 'suspended', GRID_PAGE_SIZE + 10]]);
  const first = await (await get('/browsers/grid')).text();
  const next = await (await get(pageLink(first, 'browser-grid-older'))).text();
  assert.deepEqual(
    cardNames(next),
    Array.from({ length: 10 }, (_, i) => `b${10 - i}`)
  );
  assert.equal(pageLink(next, 'browser-grid-older'), undefined);
  const back = await (await get(pageLink(next, 'browser-grid-newer'))).text();
  assert.deepEqual(cardNames(back), cardNames(first));
  assert.equal(pageLink(back, 'browser-grid-newer'), undefined);
});

test('GET /browsers/grid filters by status before it pages, so a page stays full', async () => {
  const get = await signInWithBrowsers([
    ['live', 'running', GRID_PAGE_SIZE],
    ['gone', 'terminated', 10]
  ]);
  const active = await (await get('/browsers/grid')).text();
  assert.equal(cardNames(active).length, GRID_PAGE_SIZE);
  assert.ok(cardNames(active).every((name) => name.startsWith('live')));
  assert.equal(pageLink(active, 'browser-grid-older'), undefined);
  const terminated = await (await get('/browsers/grid?status=terminated')).text();
  assert.equal(cardNames(terminated).length, 10);
  assert.ok(cardNames(terminated).every((name) => name.startsWith('gone')));
  assert.match(terminated, /href="\/browsers\/move"/);
});

test('GET /browsers/grid shows the empty state and no page links without browsers', async () => {
  const get = await signInWithBrowsers([]);
  const body = await (await get('/browsers/grid')).text();
  assert.match(body, /No browsers yet\./);
  assert.doesNotMatch(body, /browser-grid-pages/);
});

test('GET /browsers/grid keeps the page and the filter in the poll URL and in the page links', async () => {
  const get = await signInWithBrowsers([['gone', 'terminated', GRID_PAGE_SIZE * 2 + 5]]);
  const first = await (await get('/browsers/grid?status=terminated')).text();
  const next = pageLink(first, 'browser-grid-older');
  assert.match(next, /^\/browsers\/grid\?status=terminated&before=\d+$/);
  const body = await (await get(next)).text();
  const poll = body.match(/<div\s+id="browser-view"\s+hx-get="([^"]+)"/)[1].replaceAll('&amp;', '&');
  assert.equal(poll, next);
  assert.deepEqual(cardNames(await (await get(poll)).text()), cardNames(body));
  assert.match(pageLink(body, 'browser-grid-newer'), /^\/browsers\/grid\?status=terminated&after=\d+$/);
  assert.match(pageLink(body, 'browser-grid-older'), /^\/browsers\/grid\?status=terminated&before=\d+$/);
});

test('GET /browsers/grid falls back to the first page when Previous finds no newer browser', async () => {
  const get = await signInWithBrowsers([['b', 'suspended', GRID_PAGE_SIZE * 2 + 20]]);
  const first = await (await get('/browsers/grid')).text();
  const second = await (await get(pageLink(first, 'browser-grid-older'))).text();
  const previous = pageLink(second, 'browser-grid-newer');
  await (
    await getDatabase()
  ).query(`UPDATE browser_instances SET status='terminated' WHERE browser_name = ANY($1)`, [cardNames(first)]);
  const reloaded = await (await get(pageLink(first, 'browser-grid-older'))).text();
  assert.equal(pageLink(reloaded, 'browser-grid-newer'), undefined);
  const body = await (await get(previous)).text();
  assert.deepEqual(cardNames(body), cardNames(second));
  assert.equal(pageLink(body, 'browser-grid-newer'), undefined);
  assert.ok(pageLink(body, 'browser-grid-older'));
  assert.match(body, /<div\s+id="browser-view"\s+hx-get="\/browsers\/grid"/);
});

test('GET /browsers/grid falls back to the first page when Next finds no older browser', async () => {
  const get = await signInWithBrowsers([['b', 'suspended', GRID_PAGE_SIZE + 10]]);
  const first = await (await get('/browsers/grid')).text();
  const next = pageLink(first, 'browser-grid-older');
  await (
    await getDatabase()
  ).query(`UPDATE browser_instances SET status='terminated' WHERE browser_name <> ALL($1)`, [cardNames(first)]);
  const body = await (await get(next)).text();
  assert.deepEqual(cardNames(body), cardNames(first));
  assert.equal(pageLink(body, 'browser-grid-newer'), undefined);
  assert.equal(pageLink(body, 'browser-grid-older'), undefined);
  assert.match(body, /<div\s+id="browser-view"\s+hx-get="\/browsers\/grid"/);
});

test('GET /browsers/grid ignores a cursor that is not a browser id', async () => {
  const get = await signInWithBrowsers([['b', 'suspended', GRID_PAGE_SIZE + 10]]);
  const first = cardNames(await (await get('/browsers/grid')).text());
  for (const query of ['before=abc', 'before=0', 'after=-1', 'before=1', 'after=9223372036854775808', 'page=999']) {
    const body = await (await get(`/browsers/grid?${query}`)).text();
    assert.deepEqual(cardNames(body), first);
    assert.match(body, /<div\s+id="browser-view"\s+hx-get="\/browsers\/grid"/);
  }
});

test('GET /browsers/grid keeps the Next boundary when browsers change between requests', async () => {
  const get = await signInWithBrowsers([['b', 'running', GRID_PAGE_SIZE * 2 + 1]]);
  const first = await (await get('/browsers/grid')).text();
  const next = pageLink(first, 'browser-grid-older');
  const db = await getDatabase();
  const boundary = cardNames(first).at(-1);
  const {
    rows: [owner]
  } = await db.query('SELECT workspace_id, user_id FROM browser_instances LIMIT 1');
  await db.query('DELETE FROM browser_instances WHERE browser_name=$1', [boundary]);
  await db.query("UPDATE browser_instances SET status='suspended' WHERE browser_name IN ('b51', 'b52')");
  await launchBrowserInstance({ workspaceId: owner.workspace_id, userId: owner.user_id, browserName: 'newest' });
  const second = await (await get(next)).text();
  const poll = second.match(/<div\s+id="browser-view"\s+hx-get="([^"]+)"/)[1];
  assert.deepEqual(cardNames(await (await get(poll)).text()), cardNames(second));
  const third = await (await get(pageLink(second, 'browser-grid-older'))).text();
  assert.deepEqual(
    [...cardNames(first), ...cardNames(second), ...cardNames(third)],
    Array.from({ length: GRID_PAGE_SIZE * 2 + 1 }, (_, i) => `b${GRID_PAGE_SIZE * 2 + 1 - i}`)
  );
  assert.equal(cardNames(await (await get('/browsers/grid')).text())[0], 'newest');
  await db.query("DELETE FROM browser_instances WHERE browser_name='b1'");
  const recovered = await (await get(pageLink(second, 'browser-grid-older'))).text();
  assert.equal(cardNames(recovered)[0], 'newest');
});

test('GET /browsers/grid only uses rows from the current workspace', async () => {
  const get = await signInWithBrowsers([['b', 'running', GRID_PAGE_SIZE + 1]]);
  const other = await findOrCreateUser({ email: 'other@example.com' });
  const workspace = await ensurePersonalWorkspace({
    userId: other.data.id,
    email: 'other@example.com',
    personalWorkspaceId: null
  });
  const db = await getDatabase();
  const {
    rows: [foreign]
  } = await db.query(
    `INSERT INTO browser_instances (workspace_id, user_id, browser_name, status, public_id, os)
     VALUES ($1, $2, 'other-browser', 'running', 'Bother', 'debian-13') RETURNING id`,
    [workspace.data.workspaceId, other.data.id]
  );
  const first = await (await get(`/browsers/grid?before=${foreign.id}`)).text();
  assert.deepEqual(
    cardNames(first),
    Array.from({ length: GRID_PAGE_SIZE }, (_, i) => `b${GRID_PAGE_SIZE + 1 - i}`)
  );
  assert.deepEqual(cardNames(await (await get('/browsers/grid')).text()), cardNames(first));
  assert.equal(pageLink(first, 'browser-grid-newer'), undefined);
  assert.deepEqual(cardNames(await (await get(pageLink(first, 'browser-grid-older'))).text()), ['b1']);
});

test('GET /browsers/grid keeps Previous clear of the current page after a deletion', async () => {
  const get = await signInWithBrowsers([['b', 'running', GRID_PAGE_SIZE + 1]]);
  const first = await (await get('/browsers/grid')).text();
  const second = await (await get(pageLink(first, 'browser-grid-older'))).text();
  await (await getDatabase()).query('DELETE FROM browser_instances WHERE browser_name=$1', [cardNames(first)[0]]);
  const previous = pageLink(second, 'browser-grid-newer');
  const body = await (await get(previous)).text();
  assert.deepEqual(cardNames(body), cardNames(first).slice(1));
  assert.match(body, /hx-get="\/browsers\/grid\?after=\d+"/);
  assert.deepEqual(cardNames(await (await get(pageLink(body, 'browser-grid-older'))).text()), cardNames(second));
});

test('GET /browsers/grid returns a failed request when the page query fails', async (t) => {
  const get = await signInWithBrowsers([['b', 'running', GRID_PAGE_SIZE + 1]]);
  const first = await (await get('/browsers/grid')).text();
  const next = pageLink(first, 'browser-grid-older');
  const db = await getDatabase();
  const query = db.query;
  const failure = t.mock.method(db, 'query', (sql, params) => {
    if (sql.startsWith('WITH page AS')) throw new Error('Page query failed');
    return query.call(db, sql, params);
  });
  assert.equal((await get(next)).status, 500);
  failure.mock.restore();
  assert.deepEqual(cardNames(await (await get(next)).text()), ['b1']);
});

test('GET /browsers/grid shows the first page after Previous reaches it, so the poll shows a new browser', async () => {
  const get = await signInWithBrowsers([['b', 'suspended', GRID_PAGE_SIZE + 10]]);
  const first = await (await get('/browsers/grid')).text();
  const second = await (await get(pageLink(first, 'browser-grid-older'))).text();
  const back = await (await get(pageLink(second, 'browser-grid-newer'))).text();
  const poll = back.match(/<div\s+id="browser-view"\s+hx-get="([^"]+)"/)[1];
  assert.equal(poll, '/browsers/grid');
  const owner = (await (await getDatabase()).query('SELECT workspace_id, user_id FROM browser_instances LIMIT 1'))
    .rows[0];
  await launchBrowserInstance({
    workspaceId: owner.workspace_id,
    userId: owner.user_id,
    browserName: 'newest',
    browserDescription: ''
  });
  const polled = cardNames(await (await get(poll)).text());
  assert.equal(polled[0], 'newest');
  assert.equal(polled.length, GRID_PAGE_SIZE);
});
