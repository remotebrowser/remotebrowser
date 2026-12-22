import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { createSessionCookie, readSessionCookie } = await import('../../auth/session.js');
const { routes } = await import('./index.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { createWorkspace, createCollaborator, ensurePersonalWorkspace } = await import('../../models/workspaces.js');
const { launchBrowserInstance, updateBrowserInstanceStatus, getBrowserInstance } =
  await import('../../models/browsers.js');

const setupApp = () => {
  const app = new Hono();
  app.route('/browsers', routes);
  return app;
};

let userId;
let userPublicId;

const makeSessionCookie = (over = {}) =>
  createSessionCookie({ publicId: userPublicId, email: 'user@example.com', issuedAt: Date.now(), ...over });

// Seeds the signed-in user and its personal workspace, and returns the
// generated workspace id.
let activeWorkspaceId;

const makeUser = async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  userId = created.data.id;
  userPublicId = created.data.publicId;
  const workspace = await ensurePersonalWorkspace({
    userId,
    email: 'user@example.com',
    personalWorkspaceId: null
  });
  activeWorkspaceId = workspace.data.workspaceId;
  return activeWorkspaceId;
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

test('GET /browsers redirects an unauthenticated visitor to /signin', async () => {
  const app = setupApp();
  const res = await app.request('/browsers');
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin');
});

test("GET /browsers renders the visitor's own workspace with no workspace chosen", async () => {
  await makeUser();
  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request('/browsers', { headers: { cookie: `session=${cookie}` } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, />user@example\.com</);
  assert.match(body, /class="browser-table-actions">\s*<a href="\/browsers\/launch"/);
  assert.match(body, /class="breadcrumbs"/);
  assert.match(body, /class="workspace-switcher-name">Personal workspace</);
  assert.match(body, /aria-current="page">Browsers/);
  assert.match(body, /No browsers yet\./);
});

// Deleting a personal workspace while the user's pointer still named it, then
// watching the page self-heal, cannot be set up anymore: the FK from
// users.personal_workspace_id to workspaces forbids deleting a workspace a
// user still points at. The repair codepath itself (src/models/browsers.js's
// ensureWorkspaceForRepair) is still covered directly in
// src/models/browsers_tests.js.

test("GET /browsers renders a table of the active workspace's browser instances, newest first", async () => {
  const workspaceId = await makeUser();
  const otter = await launchBrowserInstance({
    workspaceId,
    userId,
    browserName: 'calm-otter',
    browserDescription: ''
  });
  await updateBrowserInstanceStatus({
    workspaceId,
    browserInstanceId: otter.data.browserInstanceId,
    toStatus: 'running'
  });
  const fox = await launchBrowserInstance({
    workspaceId,
    userId,
    browserName: 'brave-fox',
    browserDescription: ''
  });
  await updateBrowserInstanceStatus({
    workspaceId,
    browserInstanceId: fox.data.browserInstanceId,
    toStatus: 'running'
  });

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request('/browsers', { headers: { cookie: `session=${cookie}` } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /<th>Name<\/th>/);
  assert.match(body, /<th>Status<\/th>/);
  assert.match(
    body,
    new RegExp(
      `<a href="/browsers/${otter.data.publicId}" id="browser-link-${otter.data.publicId}"\\s*>calm-otter</a\\s*>`
    )
  );
  assert.match(
    body,
    new RegExp(`<a href="/browsers/${fox.data.publicId}" id="browser-link-${fox.data.publicId}"\\s*>brave-fox</a\\s*>`)
  );
  const foxIndex = body.indexOf('brave-fox');
  const otterIndex = body.indexOf('calm-otter');
  assert.ok(foxIndex > -1 && otterIndex > -1, 'both browser names render');
  assert.ok(foxIndex < otterIndex, 'the newer instance (brave-fox) renders before the older one');
});

// A page load only reads; nothing about a browser's status is written synchronously.
test('GET /browsers does not touch browser statuses on page load', async () => {
  const workspaceId = await makeUser();
  const launched = await launchBrowserInstance({
    workspaceId,
    userId,
    browserName: 'calm-otter',
    browserDescription: ''
  });
  await updateBrowserInstanceStatus({
    workspaceId,
    browserInstanceId: launched.data.browserInstanceId,
    toStatus: 'running'
  });

  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request('/browsers', { headers: { cookie: `session=${cookie}` } });
  assert.equal(res.status, 200);
  const fetched = await getBrowserInstance({ workspaceId, browserInstanceId: launched.data.browserInstanceId });
  assert.equal(fetched.data.status, 'running', 'nothing should be written synchronously after the page load');
});

// Session names a workspace caller is no longer on; middleware heals it.
test('GET /browsers redirects to / and clears a stale active workspace', async () => {
  await makeUser();
  const app = setupApp();
  const cookie = makeSessionCookie({ activeWorkspaceId: 2222 });
  const res = await app.request('/browsers', { headers: { cookie: `session=${cookie}` } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
  const rewritten = res.headers.get('set-cookie');
  assert.ok(rewritten, 'the stale choice must be cleared, not just bypassed once');
  const token = decodeURIComponent(rewritten.match(/^session=([^;]*)/)[1]);
  assert.equal(readSessionCookie(token).activeWorkspaceId, undefined);
});

// Re-renders the page server-side each tick, so tabs see fresh status.
test('GET /browsers polls itself every few seconds to pick up a status change', async () => {
  await makeUser();
  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request('/browsers', { headers: { cookie: `session=${cookie}` } });
  const body = await res.text();
  assert.match(body, /<script src="\/htmx\.min\.js"><\/script>/);
  assert.match(
    body,
    /<div id="browser-results">\s*<div\s+id="browser-view"\s+hx-get="\/browsers"\s+hx-trigger="every 3s"\s+hx-target="#browser-results"\s+hx-select="#browser-view"\s+hx-swap="innerHTML"\s+hx-sync="#browser-toolbar:abort"\s*>/
  );
});

test('GET /browsers offers list and grid toggles with the list pressed', async () => {
  await makeUser();
  const cookie = makeSessionCookie();
  const res = await setupApp().request('/browsers', { headers: { cookie: `session=${cookie}` } });
  const body = await res.text();
  assert.match(body, /hx-get="\/browsers"[^>]*aria-pressed="true"/);
  assert.match(body, /hx-get="\/browsers\/grid"[^>]*aria-pressed="false"/);
});

test('the list keeps the tag filter in its links and filter row', async () => {
  await makeUser();
  const cookie = makeSessionCookie();
  const get = async (path) => (await setupApp().request(path, { headers: { cookie: `session=${cookie}` } })).text();
  const filters = 'status=suspended&tag=env%3Aqa';
  const list = await get(`/browsers?${filters}`);
  assert.match(
    list,
    new RegExp(`hx-get="/browsers/grid\\?${filters.replaceAll('&', '&amp;')}"[^>]*aria-pressed="false"`)
  );
  assert.match(list, new RegExp(`hx-get="/browsers\\?${filters.replaceAll('&', '&amp;')}"`));
  assert.match(list, /<span class="filter-pill-text">status:suspended<\/span>/);
  assert.match(list, /<span class="filter-pill-text">env:qa<\/span>/);
  assert.match(list, /<input type="hidden" name="tag" value="env:qa"/);
  const plain = await get('/browsers');
  assert.match(plain, /hx-get="\/browsers"[^>]*aria-pressed="true"/);
  assert.doesNotMatch(plain, /filter-pill/);
});

test('GET /browsers filters the list by tag, with a pill that removes the filter', async () => {
  const workspaceId = await makeUser();
  const make = (browserName, tags) => launchBrowserInstance({ workspaceId, userId, browserName, tags });
  await make('qa-one', ['env:qa']);
  await make('qa-two', ['env:qa', 'team:a']);
  await make('dev-one', ['env:dev']);
  const cookie = makeSessionCookie();
  const names = async (query, htmx) => {
    const body = await (
      await setupApp().request(`/browsers${query}`, {
        headers: {
          cookie: `session=${cookie}`,
          ...(htmx && { 'hx-request': 'true', 'x-workspace-id': String(workspaceId) })
        }
      })
    ).text();
    return { body, names: [...body.matchAll(/id="browser-link-[^"]+"\s*>([^<]+)</g)].map((m) => m[1]) };
  };
  const hit = await names('?tag=ENV%3AQA');
  assert.deepEqual(hit.names, ['qa-two', 'qa-one']);
  assert.match(hit.body, /<a\s+class="filter-pill-remove"\s+href="\/browsers"/);
  assert.deepEqual((await names('?tag=team%3Aa')).names, ['qa-two']);
  assert.deepEqual((await names('?tag=nothing')).names, []);
  assert.match((await names('?tag=nothing')).body, /No browsers match the filters\./);
  assert.deepEqual((await names('?tag=')).names, ['dev-one', 'qa-two', 'qa-one']);
  assert.deepEqual((await names('?tag=env%3Aqa&tag=team%3Aa')).names, ['qa-two']);
  assert.deepEqual((await names('?filter=ENV%3AQA%2C%20team%3Aa', true)).names, ['qa-two']);
});

test('GET /browsers answers 400 for a bad filter entry, and redirects typed entries to the address', async () => {
  await makeUser();
  const cookie = makeSessionCookie();
  const get = (path) => setupApp().request(path, { headers: { cookie: `session=${cookie}` } });
  const bad = await get('/browsers?tag=two%20words');
  assert.equal(bad.status, 400);
  assert.doesNotMatch(await bad.text(), /undefined/);
  assert.equal((await get('/browsers?filter=status%3Abogus')).status, 400);
  const typed = await get('/browsers?status=error&filter=status%3Arunning%20QA');
  assert.equal(typed.status, 303);
  assert.equal(typed.headers.get('location'), '/browsers?status=running&tag=qa');
  assert.equal((await get('/browsers?utm_source=mail&os=debian-13')).status, 200);
});

test('the list shows a browser\u2019s tags as chips after its name, and nothing for an untagged browser', async () => {
  const workspaceId = await makeUser();
  const tagged = await launchBrowserInstance({
    workspaceId,
    userId,
    browserName: 'tagged-one',
    tags: ['env:qa', 'team:a']
  });
  const plain = await launchBrowserInstance({ workspaceId, userId, browserName: 'plain-one' });
  const cookie = makeSessionCookie();
  const body = await (await setupApp().request('/browsers', { headers: { cookie: `session=${cookie}` } })).text();
  const cell = (publicId) => body.match(new RegExp(`id="browser-link-${publicId}"[\\s\\S]*?</td>`))[0];
  assert.match(
    cell(tagged.data.publicId),
    /tagged-one<\/a\s*>\s*<span class="browser-tags" title="env:qa, team:a">\s*<span class="browser-tag">env:qa<\/span>\s*<span class="browser-tag">team:a<\/span>/
  );
  assert.doesNotMatch(cell(plain.data.publicId), /browser-tags/);
});

test('GET /browsers keeps the move link when a filter hides every movable browser', async () => {
  const workspaceId = await makeUser();
  const tagged = await launchBrowserInstance({ workspaceId, userId, browserName: 'tagged', tags: ['env:qa'] });
  await updateBrowserInstanceStatus({
    workspaceId,
    browserInstanceId: tagged.data.browserInstanceId,
    toStatus: 'running'
  });
  const cookie = makeSessionCookie();
  const body = await (
    await setupApp().request('/browsers?tag=nothing', { headers: { cookie: `session=${cookie}` } })
  ).text();
  assert.match(body, MOVE_LINK);
});

test('GET /browsers renders the active shared workspace with unprefixed links', async () => {
  await makeUser();
  await makeSharedWorkspace({ workspaceId: 3333 });
  const app = setupApp();
  const cookie = makeSessionCookie({ activeWorkspaceId: 3333 });
  const res = await app.request('/browsers', { headers: { cookie: `session=${cookie}` } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Acme Corp/);
  assert.match(body, /class="browser-table-actions">\s*<a href="\/browsers\/launch"/);
  assert.match(body, /class="workspace-switcher-name">Acme Corp</);
  assert.match(body, /aria-current="page">Browsers/);
  assert.match(body, /No browsers yet\./);
});

const makeBrowser = async (workspaceId, browserName, status) => {
  const created = await launchBrowserInstance({ workspaceId, userId, browserName, browserDescription: '' });
  await updateBrowserInstanceStatus({
    workspaceId,
    browserInstanceId: created.data.browserInstanceId,
    toStatus: status
  });
};

const makeMixedBrowsers = async () => {
  const workspaceId = await makeUser();
  await makeBrowser(workspaceId, 'brave-fox', 'running');
  await makeBrowser(workspaceId, 'calm-otter', 'suspended');
  await makeBrowser(workspaceId, 'gone-lynx', 'terminated');
};

const fetchBrowsers = async (path) => {
  const res = await setupApp().request(path, { headers: { cookie: `session=${makeSessionCookie()}` } });
  return res.text();
};

test('the list and the grid set the htmx history config in the head, with indicator styles still off', async () => {
  await makeMixedBrowsers();
  const expected = { includeIndicatorStyles: false, historyCacheSize: 0, refreshOnHistoryMiss: true };
  for (const path of ['/browsers', '/browsers?status=all']) {
    const body = await fetchBrowsers(path);
    const content = body.match(/<head>[\s\S]*<meta name="htmx-config" content="([^"]*)"[\s\S]*<\/head>/)[1];
    assert.deepEqual(JSON.parse(content.replaceAll('&quot;', '"').replaceAll('&amp;', '&')), expected);
  }
});

test('GET /browsers leaves out terminated browsers by default', async () => {
  await makeMixedBrowsers();
  const body = await fetchBrowsers('/browsers');
  assert.match(body, /brave-fox/);
  assert.match(body, /calm-otter/);
  assert.doesNotMatch(body, /gone-lynx/);
  assert.doesNotMatch(body, /filter-pill/);
});

test('GET /browsers?status=all shows every browser, terminated ones included', async () => {
  await makeMixedBrowsers();
  const body = await fetchBrowsers('/browsers?status=all');
  assert.match(body, /brave-fox/);
  assert.match(body, /calm-otter/);
  assert.match(body, /gone-lynx/);
});

test('GET /browsers?status=terminated shows only terminated browsers and keeps the filter', async () => {
  await makeMixedBrowsers();
  const body = await fetchBrowsers('/browsers?status=terminated');
  assert.match(body, /gone-lynx/);
  assert.doesNotMatch(body, /brave-fox/);
  assert.doesNotMatch(body, /calm-otter/);
  assert.match(body, /<span class="filter-pill-text">status:terminated<\/span>/);
  assert.match(body, /<div\s+id="browser-view"\s+hx-get="\/browsers\?status=terminated"\s+hx-trigger="every 3s"/);
  assert.match(body, /hx-get="\/browsers\/grid\?status=terminated"/);
});

test('GET /browsers with an unknown status falls back to the active filter', async () => {
  await makeMixedBrowsers();
  const body = await fetchBrowsers('/browsers?status=bogus');
  assert.match(body, /brave-fox/);
  assert.doesNotMatch(body, /gone-lynx/);
  assert.doesNotMatch(body, /filter-pill/);
});

test('GET /browsers says no browsers match when the filter leaves none', async () => {
  await makeMixedBrowsers();
  const body = await fetchBrowsers('/browsers?status=error');
  assert.match(body, /No\s+error\s+browsers\./);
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

test('GET /browsers gives every link in the polled #browser-view a stable id, so focus survives the poll', async () => {
  const workspaceId = await makeUser();
  const otter = await launchBrowserInstance({ workspaceId, userId, browserName: 'calm-otter' });
  const fox = await launchBrowserInstance({ workspaceId, userId, browserName: 'brave-fox' });
  const body = await (
    await setupApp().request('/browsers', { headers: { cookie: `session=${makeSessionCookie()}` } })
  ).text();
  assert.match(
    body,
    new RegExp(`<a href="/browsers/${otter.data.publicId}" id="browser-link-${otter.data.publicId}"\\s*>`)
  );
  assert.match(body, new RegExp(`id="browser-link-${fox.data.publicId}"`));
  assertFocusablesKeepIds(body.match(/id="browser-view"[\s\S]*?<div class="browser-table-actions">/)[0]);
});

const MOVE_LINK = /<a href="\/browsers\/move"/;

test('GET /browsers offers the move only when the personal workspace has a browser to move', async () => {
  const workspaceId = await makeUser();
  const app = setupApp();
  const cookie = makeSessionCookie();
  const list = async () => (await app.request('/browsers', { headers: { cookie: `session=${cookie}` } })).text();
  assert.doesNotMatch(await list(), MOVE_LINK);

  const starting = await launchBrowserInstance({ workspaceId, userId, browserName: 'calm-otter' });
  assert.doesNotMatch(await list(), MOVE_LINK);

  await updateBrowserInstanceStatus({
    workspaceId,
    browserInstanceId: starting.data.browserInstanceId,
    toStatus: 'running'
  });
  assert.match(await list(), MOVE_LINK);
});

test('GET /browsers?moved=2 in the shared workspace says what moved and links to a new API key', async () => {
  await makeUser();
  await makeSharedWorkspace({ workspaceId: 9001 });
  const cookie = makeSessionCookie({ activeWorkspaceId: 9001 });
  const res = await setupApp().request('/browsers?moved=2', { headers: { cookie: `session=${cookie}` } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /role="status"[^>]*>[\s\S]*Moved 2 browsers from your personal workspace to Acme Corp\./);
  assert.match(body, /Your personal API keys and CLI logins no longer reach them\./);
  assert.match(body, /<a href="\/api-keys\/generate"[^>]*>Create an API key for Acme Corp<\/a>/);
});

test('GET /browsers?moved=1 says browser, not browsers', async () => {
  await makeUser();
  await makeSharedWorkspace({ workspaceId: 9001 });
  const cookie = makeSessionCookie({ activeWorkspaceId: 9001 });
  const res = await setupApp().request('/browsers?moved=1', { headers: { cookie: `session=${cookie}` } });
  assert.match(await res.text(), /Moved 1 browser from your personal workspace/);
});

test('GET /browsers ignores a moved count that is not a positive number, or in the personal workspace', async () => {
  await makeUser();
  await makeSharedWorkspace({ workspaceId: 9001 });
  const app = setupApp();
  const shared = makeSessionCookie({ activeWorkspaceId: 9001 });
  for (const moved of ['0', '-3', 'abc', '2x']) {
    const res = await app.request(`/browsers?moved=${moved}`, { headers: { cookie: `session=${shared}` } });
    assert.doesNotMatch(await res.text(), /Moved /, moved);
  }
  const personal = await app.request('/browsers?moved=2', {
    headers: { cookie: `session=${makeSessionCookie()}` }
  });
  assert.doesNotMatch(await personal.text(), /Moved /);
});

const suggestions = async (query, cookie = makeSessionCookie()) => {
  const joined = query.includes('w=') ? query : `${query}${query ? '&' : '?'}w=${activeWorkspaceId}`;
  const res = await setupApp().request(`/browsers/filter-suggestions${joined}`, {
    headers: { cookie: `session=${cookie}` }
  });
  return { res, list: await res.json() };
};

const launchTagged = async (workspaceId, uid, tags, count = 1) => {
  for (let i = 0; i < count; i++) {
    await launchBrowserInstance({ workspaceId, userId: uid, browserName: `s-${tags.join('-')}-${i}`, tags });
  }
};

test('filter suggestions answer an unauthenticated visitor with a redirect to /signin', async () => {
  const res = await setupApp().request('/browsers/filter-suggestions?q=a');
  assert.equal(res.status, 303);
});

test('filter suggestions list the tags of the active workspace only, matching the prefix, most used first', async () => {
  const workspaceId = await makeUser();
  const other = await findOrCreateUser({ email: 'other@example.com' });
  const otherWorkspace = await ensurePersonalWorkspace({
    userId: other.data.id,
    email: 'other@example.com',
    personalWorkspaceId: null
  });
  await launchTagged(workspaceId, userId, ['env:qa', 'team:a'], 2);
  await launchTagged(workspaceId, userId, ['env:dev'], 1);
  await launchTagged(workspaceId, userId, ['env:prod', 'ci'], 3);
  await launchTagged(otherWorkspace.data.workspaceId, other.data.id, ['env:secret', 'envy'], 5);
  const { res, list } = await suggestions('?q=env');
  assert.equal(res.status, 200);
  assert.deepEqual(list, ['env:prod', 'env:qa', 'env:dev']);
  assert.deepEqual((await suggestions('?q=ENV:Q')).list, ['env:qa']);
  assert.deepEqual((await suggestions('?q=team')).list, ['team:a']);
  assert.deepEqual((await suggestions('?q=secret')).list, []);
  assert.deepEqual((await suggestions('?q=envy')).list, []);
});

test('filter suggestions count the tags of terminated browsers and leave out a tag that starts with status:', async () => {
  const workspaceId = await makeUser();
  const made = await launchBrowserInstance({ workspaceId, userId, browserName: 'gone', tags: ['old'] });
  await updateBrowserInstanceStatus({
    workspaceId,
    browserInstanceId: made.data.browserInstanceId,
    toStatus: 'terminated'
  });
  await launchBrowserInstance({ workspaceId, userId, browserName: 'x', tags: ['status:qa', 'stable'] });
  assert.deepEqual((await suggestions('?q=old')).list, ['old']);
  assert.deepEqual((await suggestions('?q=st')).list, ['stable']);
});

test('filter suggestions treat _ as a plain character and never as a wildcard', async () => {
  const workspaceId = await makeUser();
  await launchTagged(workspaceId, userId, ['a_b', 'axb', 'a-b']);
  assert.deepEqual((await suggestions('?q=a_')).list, ['a_b']);
  const { listFilterTags } = await import('../../models/browsers.js');
  await launchTagged(workspaceId, userId, ['100%', 'back\\slash']);
  assert.deepEqual(await listFilterTags({ workspaceId, prefix: '%' }), []);
  assert.deepEqual(await listFilterTags({ workspaceId, prefix: 'back\\' }), ['back\\slash']);
  assert.deepEqual(await listFilterTags({ workspaceId, prefix: 'bac_' }), []);
});

test('filter suggestions return at most 20 tags, ordered by use and then by name', async () => {
  const workspaceId = await makeUser();
  for (let i = 0; i < 22; i++)
    await launchTagged(workspaceId, userId, [`t${String(i).padStart(2, '0')}`], i < 2 ? 2 : 1);
  const { list } = await suggestions('?q=t');
  assert.equal(list.length, 20);
  assert.deepEqual(list.slice(0, 3), ['t00', 't01', 't02']);
});

test('filter suggestions answer an empty list when the page workspace is not the active workspace', async () => {
  const workspaceId = await makeUser();
  await launchTagged(workspaceId, userId, ['abc']);
  assert.deepEqual((await suggestions(`?q=abc&w=${workspaceId}`)).list, ['abc']);
  for (const w of ['w=', `w=${workspaceId + 1}`, `w=${workspaceId}0`]) {
    const { res, list } = await suggestions(`?q=abc&${w}`);
    assert.equal(res.status, 200);
    assert.deepEqual(list, []);
  }
});

test('filter suggestions read only the newest browsers of the workspace', async () => {
  const workspaceId = await makeUser();
  await launchTagged(workspaceId, userId, ['oldest']);
  await launchTagged(workspaceId, userId, ['middle']);
  await launchTagged(workspaceId, userId, ['newest']);
  const { listFilterTags } = await import('../../models/browsers.js');
  assert.deepEqual(await listFilterTags({ workspaceId, prefix: '', scan: 2 }), ['middle', 'newest']);
  assert.deepEqual(await listFilterTags({ workspaceId, prefix: '', scan: 1 }), ['newest']);
  assert.deepEqual((await listFilterTags({ workspaceId, prefix: '' })).sort(), ['middle', 'newest', 'oldest']);
});

test('filter suggestions answer an empty list with 200 for an empty or invalid q', async () => {
  const workspaceId = await makeUser();
  await launchTagged(workspaceId, userId, ['abc']);
  for (const query of ['', '?q=', '?q=a%20b', '?q=a%25', `?q=${'a'.repeat(41)}`, '?q=%E2%84%AA', '?q=a%00']) {
    const { res, list } = await suggestions(query);
    assert.equal(res.status, 200, query);
    assert.deepEqual(list, [], query);
  }
  assert.deepEqual((await suggestions(`?q=${'a'.repeat(40)}`)).list, []);
});

test('the filter field offers the statuses it accepts, without the default one', async () => {
  await makeUser();
  const body = await fetchBrowsers('/browsers');
  const input = body.match(/<input\s+id="filter-entry"[\s\S]*?\/>/)[0];
  assert.match(input, /data-statuses="all starting running suspended error terminated"/);
  assert.match(input, new RegExp(`data-workspace="${activeWorkspaceId}"`));
  assert.match(
    input,
    /role="combobox"\s+aria-expanded="false"\s+aria-controls="filter-suggestions"\s+aria-autocomplete="list"/
  );
  assert.match(body, /<ul id="filter-suggestions" class="suggestions" role="listbox" aria-label="Suggestions" hidden>/);
});
