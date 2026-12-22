import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { createSessionCookie } = await import('../../auth/session.js');
const { routes, GRID_PAGE_SIZE } = await import('./grid.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { routes: listRoutes } = await import('./index.js');
const { ensurePersonalWorkspace, createWorkspace, createCollaborator } = await import('../../models/workspaces.js');
const { launchBrowserInstance, recordProvisionedBrowser, updateBrowserInstanceStatus } =
  await import('../../models/browsers.js');
const { getDatabase } = await import('../../db/database.js');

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

test('the grid sets the htmx history config in the head, with indicator styles still off', async () => {
  const get = await signInWithBrowsers([['t', 'running', 1]]);
  const body = await (await get('/browsers/grid')).text();
  const content = body.match(/<head>[\s\S]*<meta name="htmx-config" content="([^"]*)"[\s\S]*<\/head>/)[1];
  assert.deepEqual(JSON.parse(content.replaceAll('&quot;', '"').replaceAll('&amp;', '&')), {
    includeIndicatorStyles: false,
    historyCacheSize: 0,
    refreshOnHistoryMiss: true
  });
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
  for (const [prefix, status, count, tags = []] of batches) {
    await (
      await getDatabase()
    ).query(
      `INSERT INTO browser_instances (workspace_id, user_id, browser_name, status, public_id, os, tags)
       SELECT $1, $2, $3 || g, $4, 'B' || $3 || g, 'debian-13', $6::text[] FROM generate_series(1, $5) g`,
      [workspace.data.workspaceId, created.data.id, prefix, status, count, tags]
    );
  }
  const cookie = createSessionCookie({
    publicId: created.data.publicId,
    email: 'user@example.com',
    issuedAt: Date.now()
  });
  const shown = { 'x-workspace-id': String(workspace.data.workspaceId) };
  return (path, headers = {}) =>
    setupApp().request(path, { headers: { cookie: `session=${cookie}`, ...shown, ...headers } });
};

const cardNames = (body) => [...body.matchAll(/class="browser-grid-name" title="([^"]+)"/g)].map((m) => m[1]);

const toolbar = (body) => body.match(/id="browser-toolbar"[\s\S]*?id="filter-status"/)[0];

const pageLink = (body, id) => body.match(new RegExp(`href="([^"]+)" id="${id}"`))?.[1].replaceAll('&amp;', '&');

test('the grid pages only through browsers that match the tag and status', async () => {
  const get = await signInWithBrowsers([
    ['older', 'suspended', 4, ['other']],
    ['match', 'suspended', GRID_PAGE_SIZE + 5, ['env:qa']],
    ['live', 'running', 1, ['env:qa']],
    ['newer', 'suspended', 2, ['other']]
  ]);
  const path = '/browsers/grid?status=suspended&tag=env%3Aqa';
  const expected = Array.from({ length: GRID_PAGE_SIZE + 5 }, (_, i) => `match${GRID_PAGE_SIZE + 5 - i}`);
  const first = await (await get(path)).text();
  assert.deepEqual(cardNames(first), expected.slice(0, GRID_PAGE_SIZE));
  assert.equal(pageLink(first, 'browser-grid-newer'), undefined);
  const next = pageLink(first, 'browser-grid-older');
  assert.match(next, /status=suspended&tag=env%3Aqa&before=\d+$/);
  const last = await (await get(next)).text();
  assert.deepEqual(cardNames(last), expected.slice(GRID_PAGE_SIZE));
  assert.equal(pageLink(last, 'browser-grid-older'), undefined);
  assert.match(last.match(/id="browser-view"\s+hx-get="([^"]+)"/)[1].replaceAll('&amp;', '&'), /tag=env%3Aqa/);
  const back = await (await get(pageLink(last, 'browser-grid-newer'))).text();
  assert.deepEqual(cardNames(back), cardNames(first));
  assert.equal(pageLink(back, 'browser-grid-newer'), undefined);
  const database = await getDatabase();
  const {
    rows: [beyond]
  } = await database.query("SELECT id FROM browser_instances WHERE browser_name='newer1'");
  const outside = await (await get(`${path}&before=${beyond.id}`)).text();
  assert.deepEqual(cardNames(outside), cardNames(first));
  assert.equal(pageLink(outside, 'browser-grid-newer'), undefined);
});

test('the grid shows the status and each tag as a pill that removes only itself', async () => {
  const get = await signInWithBrowsers([['t', 'suspended', 3, ['env:qa', 'team:a']]]);
  const body = await (await get('/browsers/grid?status=suspended&tag=ENV%3AQA&tag=team%3Aa')).text();
  const pills = [
    ...body.matchAll(
      /<li class="browser-tag filter-pill">\s*<span class="filter-pill-text">([^<]+)<\/span>\s*<a\s+class="filter-pill-remove"\s+href="([^"]+)"\s+hx-get="([^"]+)"\s+hx-push-url="true"\s+aria-label="Remove ([^"]+)"/g
    )
  ].map((m) => [m[1], m[2].replaceAll('&amp;', '&'), m[3] === m[2], m[4]]);
  assert.deepEqual(pills, [
    ['status:suspended', '/browsers/grid?tag=env%3Aqa&tag=team%3Aa', true, 'status:suspended'],
    ['env:qa', '/browsers/grid?status=suspended&tag=team%3Aa', true, 'env:qa'],
    ['team:a', '/browsers/grid?status=suspended&tag=env%3Aqa', true, 'team:a']
  ]);
  assert.match(body, /<input type="hidden" name="status" value="suspended"/);
  assert.equal([...body.matchAll(/<input type="hidden" name="tag"/g)].length, 2);
  const plain = await (await get('/browsers/grid')).text();
  assert.doesNotMatch(toolbar(plain), /filter-pill|type="hidden"/);
  const none = await (await get('/browsers/grid?tag=nothing')).text();
  assert.match(none, /No browsers match the filters\./);
});

test('the filter field is one text input in a form that sends the status, the tags, and the typed entries', async () => {
  const get = await signInWithBrowsers([['t', 'suspended', 3, ['env:qa']]]);
  const body = await (await get('/browsers/grid?tag=env%3Aqa')).text();
  assert.doesNotMatch(toolbar(body), /type="radio"|<select|id="filter-tag"/);
  const form = body.match(/<form[^>]*id="browser-filters"[^>]*>/)[0];
  assert.match(form, /method="get"/);
  assert.match(form, /hx-get="\/browsers\/grid"/);
  assert.match(form, /hx-target="#browser-results"/);
  assert.match(form, /hx-select-oob="#browser-toolbar"/);
  assert.match(form, /hx-sync="#browser-toolbar:drop"/);
  assert.doesNotMatch(body, /filter-pending|filter-state|data-path|data-kind/);
  const inputs = body.match(/<input\s+id="filter-entry"[\s\S]*?\/>/g);
  assert.equal(inputs.length, 1);
  assert.match(inputs[0], /type="text"\s+name="filter"/);
  assert.match(inputs[0], /pattern="[^"]+"/);
  assert.doesNotMatch(inputs[0], /maxlength/);
  assert.match(inputs[0], /title="Use a tag of 1 to 32 ASCII letters/);
  assert.match(body, /<label for="filter-entry" class="visually-hidden">/);
  assert.match(body, /<ul class="pills" aria-label="Active filters">/);
  const order = ['class="pillbox"', 'id="filter-entry"', 'id="browser-view-toggle"'].map((text) => body.indexOf(text));
  assert.ok(order[0] !== -1 && order[0] < order[1] && order[1] < order[2]);
  const results = body.match(/<div id="browser-results">\s*<div[^>]*id="browser-view"[^>]*>/)[0];
  assert.match(results, /hx-target="#browser-results"/);
  assert.match(results, /hx-swap="innerHTML"/);
  assert.match(results, /hx-sync="#browser-toolbar:abort"/);
  for (const button of body.match(/<button[^>]*hx-get="\/browsers[^>]*>/g)) {
    assert.match(button, /hx-sync="#browser-toolbar:drop"/);
    assert.match(button, /hx-target="#browser-results"/);
  }
  assert.match(body, /<script src="\/filters\.js" defer><\/script>/);
});

test('a card shows its first two tags as chips, then +N, and a status badge', async () => {
  const get = await signInWithBrowsers([
    ['many', 'running', 1, ['a', 'b', 'c', 'd']],
    ['two', 'suspended', 1, ['a', 'b']],
    ['none', 'error', 1]
  ]);
  const body = await (await get('/browsers/grid?status=all')).text();
  const card = (name) => body.match(new RegExp(`title="${name}1">[\\s\\S]*?</a\\s*>`))[0];
  const chips = (name) => [...card(name).matchAll(/class="browser-tag">([^<]+)</g)].map((m) => m[1]);
  assert.deepEqual(chips('many'), ['a', 'b']);
  assert.match(card('many'), /class="browser-tags-more">\+2</);
  assert.match(card('many'), /class="browser-tags-more browser-tags-more-narrow">\+3</);
  assert.match(card('two'), /class="browser-tags-more browser-tags-more-narrow">\+1</);
  assert.deepEqual(chips('two'), ['a', 'b']);
  assert.doesNotMatch(card('two'), /class="browser-tags-more">/);
  assert.doesNotMatch(card('none'), /browser-tags/);
  assert.match(card('many'), /class="browser-grid-status browser-status" data-status="running"/);
  assert.match(card('two'), /data-status="suspended"/);
  assert.match(card('none'), /data-status="error"/);
});

test('the grid has no filter summary line and no clear all link', async () => {
  const get = await signInWithBrowsers([['t', 'suspended', 1, ['env:qa']]]);
  const page = async (query) => (await get(`/browsers/grid${query}`)).text();
  for (const query of ['', '?tag=env%3Aqa', '?status=suspended&tag=env%3Aqa']) {
    assert.doesNotMatch(await page(query), /filter-summary|Clear filters/);
  }
  assert.doesNotMatch(await page('?status=suspended&tag=env%3Aqa'), /filter-clear-all|Clear all filters/);
  assert.match(await page(''), /<span class="filter-busy" aria-hidden="true">Filtering\.\.\.<\/span>/);
});

test('several tags match a browser only when it has all of them, and a status entry replaces the status', async () => {
  const get = await signInWithBrowsers([
    ['both', 'running', 1, ['env:qa', 'team:a']],
    ['one', 'running', 1, ['env:qa']],
    ['asleep', 'suspended', 1, ['env:qa', 'team:a']]
  ]);
  const names = async (query) => cardNames(await (await get(`/browsers/grid${query}`)).text());
  assert.deepEqual(await names('?status=running&tag=env%3Aqa&tag=team%3Aa'), ['both1']);
  assert.deepEqual(await names('?tag=env%3Aqa'), ['asleep1', 'one1', 'both1']);
  const htmx = { 'hx-request': 'true' };
  const typed = await get('/browsers/grid?status=running&tag=env%3Aqa&filter=Team%3AA%2C%20status%3Asuspended', htmx);
  assert.deepEqual(cardNames(await typed.text()), ['asleep1']);
});

test('a typed entry pushes the address built from all the pills, and a poll leaves the address alone', async () => {
  const get = await signInWithBrowsers([['t', 'suspended', 3, ['env:qa']]]);
  const headers = { 'hx-request': 'true', 'hx-trigger': 'browser-filters' };
  const typed = await get('/browsers/grid?status=suspended&tag=env%3Aqa&filter=Team%3AA%20ENV%3AQA', headers);
  assert.equal(typed.headers.get('hx-push-url'), '/browsers/grid?status=suspended&tag=env%3Aqa&tag=team%3Aa');
  assert.equal(typed.headers.get('hx-replace-url'), null);
  const clearedStatus = await get('/browsers/grid?status=running&filter=status%3Aactive', headers);
  assert.equal(clearedStatus.headers.get('hx-push-url'), '/browsers/grid');
  const poll = await get('/browsers/grid?status=suspended', { 'hx-request': 'true', 'hx-trigger': 'browser-view' });
  assert.equal(poll.headers.get('hx-push-url'), null);
  assert.equal(poll.headers.get('hx-replace-url'), null);
});

test('without htmx, a typed entry redirects to the address built from all the pills', async () => {
  const get = await signInWithBrowsers([['t', 'suspended', 3, ['env:qa']]]);
  const res = await get('/browsers/grid?status=suspended&tag=env%3Aqa&filter=Status%3ARunning+b%2Cc&after=5');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/browsers/grid?status=running&tag=env%3Aqa&tag=b&tag=c');
  assert.equal((await get('/browsers/grid?filter=')).headers.get('location'), '/browsers/grid');
});

test('the grid answers 400 for a bad entry, and ignores other keys and an unknown status in the address', async () => {
  const get = await signInWithBrowsers([['t', 'suspended', 3, ['env:qa']]]);
  const many = Array.from({ length: 11 }, (_, i) => `tag=t${i}`).join('&');
  for (const query of ['tag=a%20b', 'filter=status%3Aqa', 'filter=-a', 'filter=a%3Bb', 'filter=%E2%84%AA', many]) {
    const res = await get(`/browsers/grid?${query}`);
    assert.equal(res.status, 400, query);
    const body = await res.text();
    assert.match(body, /<h1>Invalid filter<\/h1>/);
    assert.doesNotMatch(body, /undefined/);
  }
  assert.equal((await get('/browsers/grid?status=bogus')).status, 200);
  assert.equal((await get('/browsers/grid?tag=status%3Aqa')).status, 200);
  const refused = await get('/browsers/grid?filter=status%3Abogus', { 'hx-request': 'true' });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /^Use a tag of 1 to 32 ASCII letters.*status:/);
  const many11 = await get(`/browsers/grid?${many}`, { 'hx-request': 'true' });
  assert.equal(await many11.text(), 'Use up to 10 tags.');
  const res = await get('/browsers/grid?utm_source=mail&tag=env%3Aqa');
  assert.equal(res.status, 200);
  assert.deepEqual(cardNames(await res.text()), ['t3', 't2', 't1']);
});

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

test('a request from a tab of workspace A never shows the cards of workspace B after another tab switches', async () => {
  const email = 'two-tabs@example.com';
  const user = (await findOrCreateUser({ email })).data;
  const personalId = (await ensurePersonalWorkspace({ userId: user.id, email, personalWorkspaceId: null })).data
    .workspaceId;
  const teamId = (await createWorkspace({ name: 'Beta Team', ownerId: user.id })).data.workspaceId;
  await createCollaborator({ workspaceId: teamId, userId: user.id, email, role: 'User', workspaceName: 'Beta Team' });
  await launchBrowserInstance({ workspaceId: personalId, userId: user.id, browserName: 'checkout-flow-190' });
  await launchBrowserInstance({ workspaceId: teamId, userId: user.id, browserName: 'report-scrape-178' });
  const app = new Hono();
  app.route('/browsers', listRoutes);
  app.route('/browsers', routes);
  const session = (activeWorkspaceId) =>
    `session=${createSessionCookie({ publicId: user.publicId, email, issuedAt: Date.now(), activeWorkspaceId })}`;
  const replay = (page, url, cookie, trigger) => {
    const sent = JSON.parse(page.match(/hx-headers='([^']*)'/)?.[1] ?? '{}');
    return app.request(url.replaceAll('&amp;', '&'), {
      headers: { cookie, 'hx-request': 'true', 'hx-trigger': trigger, ...sent }
    });
  };
  const assertRefused = async (res, what) => {
    const body = await res.text();
    assert.doesNotMatch(body, /report-scrape-178/, `${what} swapped in cards of the other workspace`);
    assert.equal(res.headers.get('hx-refresh'), 'true', what);
    assert.equal(body, '');
  };
  for (const path of ['/browsers', '/browsers/grid']) {
    const tabOne = await (await app.request(path, { headers: { cookie: session(personalId) } })).text();
    assert.match(tabOne, /checkout-flow-190/);
    const poll = tabOne.match(/id="browser-view"\s+hx-get="([^"]+)"/)[1];
    const toggle = tabOne.match(/hx-get="([^"]+)"[^>]*aria-pressed="false"/)[1];

    const same = await replay(tabOne, poll, session(personalId), 'browser-view');
    assert.equal(same.status, 200);
    assert.equal(same.headers.get('hx-refresh'), null);
    assert.match(await same.text(), /checkout-flow-190/);

    await assertRefused(await replay(tabOne, poll, session(teamId), 'browser-view'), `${path} poll`);
    await assertRefused(await replay(tabOne, toggle, session(teamId)), `${path} toggle`);
    await assertRefused(
      await replay(tabOne, `${path}?filter=status%3Aall`, session(teamId), 'browser-filters'),
      `${path} filter`
    );
    await assertRefused(
      await app.request(poll, { headers: { 'cookie': session(personalId), 'hx-request': 'true' } }),
      `${path} request without the workspace header`
    );
    const visit = await app.request(path, { headers: { cookie: session(teamId) } });
    assert.equal(visit.status, 200);
    assert.match(await visit.text(), /report-scrape-178/);
  }
});
