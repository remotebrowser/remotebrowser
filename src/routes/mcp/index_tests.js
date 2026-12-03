import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

// Set before anything pulls in ../../config, which freezes what it read.
process.env.PGLITE_DATA_DIR = 'memory://';

const { routes } = await import('./index.js');
const { createApiKey } = await import('../../models/apikeys.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { ensurePersonalWorkspace, createWorkspace, createCollaborator } = await import('../../models/workspaces.js');
const {
  MAX_BROWSER_LAUNCHES_PER_MINUTE,
  launchBrowserInstance,
  recordProvisionedBrowser,
  updateBrowserInstanceStatus,
  getBrowserInstanceByPublicId
} = await import('../../models/browsers.js');
const { closeDatabase, getDatabase } = await import('../../db/database.js');
const { setVmClient, createVmClient } = await import('../../vm/index.js');

test.afterEach(async () => {
  setVmClient(createVmClient());
  await closeDatabase();
});

// A fake VM client, as in src/routes/api/browsers_tests.js, so no QEMU is needed.
const fakeVms = (overrides = {}) => {
  const calls = [];
  const record = (name, result) => async () => {
    calls.push(name);
    return result;
  };
  setVmClient({
    canLaunchBrowser: record('canLaunchBrowser', true),
    launchableOses: record('launchableOses', ['debian-13', 'ubuntu-26.04', 'fedora-44']),
    launchBrowser: record('launchBrowser', { browserId: 'Qabc12345' }),
    browserExists: record('browserExists', true),
    stopBrowser: record('stopBrowser', undefined),
    suspendBrowser: record('suspendBrowser', undefined),
    resumeBrowser: record('resumeBrowser', { browserId: 'Qabc12345' }),
    browserIsRunning: record('browserIsRunning', true),
    resolveCdpUrl: record('resolveCdpUrl', null),
    setProxy: record('setProxy', undefined),
    clearProxy: record('clearProxy', undefined),
    ...overrides
  });
  return calls;
};

const statusOf = async (workspaceId, publicId) =>
  (await getBrowserInstanceByPublicId({ workspaceId, publicId })).data?.status;

// A User of a shared workspace, who may manage only their own browsers.
const makeTeam = async () => {
  const owner = await makeUser('owner@example.com');
  const member = await makeUser();
  await createWorkspace({ name: 'Acme', ownerId: owner.userId, workspaceId: 3333 });
  await createCollaborator({
    workspaceId: 3333,
    userId: member.userId,
    email: 'user@example.com',
    role: 'User',
    workspaceName: 'Acme'
  });
  return { owner: { ...owner, workspaceId: 3333 }, member: { ...member, workspaceId: 3333 } };
};

const setupApp = () => {
  const app = new Hono();
  app.route('/mcp', routes);
  return app;
};

const makeUser = async (email = 'user@example.com') => {
  const created = await findOrCreateUser({ email });
  const workspace = await ensurePersonalWorkspace({ userId: created.data.id, email, personalWorkspaceId: null });
  return { userId: created.data.id, workspaceId: workspace.data.workspaceId };
};

const makeKey = async ({ workspaceId, userId }) =>
  (await createApiKey({ workspaceId, userId, name: 'test', expiration: '1d' })).data.apiKey;

const makeBrowser = async ({ workspaceId, userId, status = 'running', description = '' }) => {
  const launched = await launchBrowserInstance({
    workspaceId,
    userId,
    browserName: 'calm-otter',
    browserDescription: description
  });
  const { browserInstanceId, publicId } = launched.data;
  await recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId: 'Qabc12345', userId });
  await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: status });
  return publicId;
};

// Streamable HTTP clients must accept both JSON and an event stream.
const post = (app, body, { apiKey, headers = {} } = {}) =>
  app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept': 'application/json, text/event-stream',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      ...headers
    },
    body: JSON.stringify(body)
  });

// A 2025-protocol reply comes as an event stream, a 2026 one as plain JSON.
const readReply = async (res) => {
  const text = await res.text();
  const data = text.startsWith('event:')
    ? text
        .split('\n')
        .find((line) => line.startsWith('data: '))
        .slice(6)
    : text;
  return JSON.parse(data);
};

const rpc = async (app, apiKey, method, params = {}) => {
  const res = await post(app, { jsonrpc: '2.0', id: 1, method, params }, { apiKey });
  assert.equal(res.status, 200);
  return (await readReply(res)).result;
};

const callTool = (app, apiKey, name, args = {}) => rpc(app, apiKey, 'tools/call', { name, arguments: args });

// The 2026-07-28 protocol has no initialize: every request carries its version
// and client info, as Claude Code sends them.
const MODERN = '2026-07-28';
const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {}
};

const modernRpc = async (app, apiKey, method, params = {}) => {
  const res = await post(
    app,
    { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: modernMeta } },
    {
      apiKey,
      headers: {
        'mcp-protocol-version': MODERN,
        'mcp-method': method,
        ...(params.name ? { 'mcp-name': params.name } : {})
      }
    }
  );
  assert.equal(res.status, 200, await res.clone().text());
  return (await readReply(res)).result;
};

const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } }
};

test('POST /mcp answers 401 with a Bearer challenge without a valid API key', async () => {
  const app = setupApp();
  for (const apiKey of [undefined, 'sk-rb-v1-nope']) {
    const res = await post(app, INITIALIZE, { apiKey });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), 'Bearer');
  }
});

test('POST /mcp refuses a request from another origin', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  const res = await post(setupApp(), INITIALIZE, { apiKey, headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
});

test('POST /mcp accepts a request from its own origin', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  const res = await post(setupApp(), INITIALIZE, { apiKey, headers: { origin: 'http://localhost' } });
  assert.equal(res.status, 200);
});

test('GET and DELETE /mcp answer 405, as the server keeps no stream or session', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  const app = setupApp();
  for (const method of ['GET', 'DELETE']) {
    const res = await app.request('/mcp', { method, headers: { authorization: `Bearer ${apiKey}` } });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get('allow'), 'POST');
  }
});

test('initialize names the server and offers tools, with no session', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  const res = await post(setupApp(), INITIALIZE, { apiKey });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('mcp-session-id'), null);
  const { result } = await readReply(res);
  assert.equal(result.serverInfo.name, 'remotebrowser');
  assert.ok(result.capabilities.tools);
});

// Pins the tool contract that clients and prompts rely on.
test('tools/list offers the browser tools, with hints that say which ones change or end a browser', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  const { tools } = await rpc(setupApp(), apiKey, 'tools/list');
  const hints = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
  assert.deepEqual(hints, {
    list_browsers: { readOnlyHint: true },
    get_browser: { readOnlyHint: true },
    launch_browser: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    suspend_browser: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    resume_browser: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    configure_browser: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    terminate_browser: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
  });
  for (const tool of tools) {
    assert.ok(tool.description, tool.name);
    assert.ok(tool.outputSchema, tool.name);
  }
  const getBrowser = tools.find((tool) => tool.name === 'get_browser');
  assert.deepEqual(getBrowser.inputSchema.required, ['browser_id']);
});

test('list_browsers lists the starting and running browsers of the key’s workspace only', async () => {
  const user = await makeUser();
  const other = await makeUser('other@example.com');
  const running = await makeBrowser({ ...user, description: 'For QA testing' });
  const starting = await makeBrowser({ ...user, status: 'starting' });
  await makeBrowser({ ...user, status: 'suspended' });
  await makeBrowser(other);
  const apiKey = await makeKey(user);
  const result = await callTool(setupApp(), apiKey, 'list_browsers');
  assert.notEqual(result.isError, true);
  const listed = result.structuredContent.browsers;
  assert.deepEqual(listed.map((browser) => browser.browser_id).sort(), [running, starting].sort());
  const qa = listed.find((browser) => browser.browser_id === running);
  assert.equal(qa.status, 'running');
  assert.equal(qa.description, 'For QA testing');
  assert.equal(qa.os, 'debian-13');
  assert.equal(typeof qa.creation_timestamp, 'number');
  // Clients that read only text still get the same data.
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
});

test('get_browser returns the browser, in any status', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser({ ...user, status: 'suspended', description: 'Kept' });
  const apiKey = await makeKey(user);
  const result = await callTool(setupApp(), apiKey, 'get_browser', { browser_id: browserId });
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent.browser_id, browserId);
  assert.equal(result.structuredContent.status, 'suspended');
  assert.equal(result.structuredContent.description, 'Kept');
});

test('get_browser reports a browser of another workspace as not found', async () => {
  const user = await makeUser();
  const other = await makeUser('other@example.com');
  const browserId = await makeBrowser(other);
  const apiKey = await makeKey(user);
  const result = await callTool(setupApp(), apiKey, 'get_browser', { browser_id: browserId });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'Browser not found.');
});

test('get_browser without a browser_id is a tool error the model can fix', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  const result = await callTool(setupApp(), apiKey, 'get_browser', {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /browser_id/);
});

test('a client on the 2026-07-28 protocol discovers the server without a fallback', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  const result = await modernRpc(setupApp(), apiKey, 'server/discover');
  assert.ok(result.supportedVersions.includes(MODERN));
  assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'remotebrowser');
  assert.ok(result.capabilities.tools);
});

test('a client on the 2026-07-28 protocol calls a tool', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const apiKey = await makeKey(user);
  const result = await modernRpc(setupApp(), apiKey, 'tools/call', {
    name: 'get_browser',
    arguments: { browser_id: browserId }
  });
  assert.equal(result.structuredContent.browser_id, browserId);
});

test('get_browser includes the proxy, with its password hidden', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const apiKey = await makeKey(user);
  fakeVms();
  await callTool(setupApp(), apiKey, 'configure_browser', {
    browser_id: browserId,
    proxy: 'http://user:secret@proxy.example.com:8080'
  });
  const result = await callTool(setupApp(), apiKey, 'get_browser', { browser_id: browserId });
  assert.equal(result.structuredContent.proxy, 'http://user:****@proxy.example.com:8080');
});

test('launch_browser launches a browser in the key’s workspace, with its settings', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  // Held back, so the launch answers while the browser is still starting.
  const calls = fakeVms({ launchBrowser: () => new Promise(() => {}) });
  const result = await callTool(setupApp(), apiKey, 'launch_browser', {
    description: 'For QA testing',
    os: 'ubuntu',
    wait: false
  });
  assert.notEqual(result.isError, true, JSON.stringify(result));
  const { browser_id: browserId, status } = result.structuredContent;
  assert.equal(status, 'starting');
  const stored = (await getBrowserInstanceByPublicId({ workspaceId: user.workspaceId, publicId: browserId })).data;
  assert.equal(stored.creatorUserId, user.userId);
  assert.equal(stored.browserDescription, 'For QA testing');
  assert.equal(stored.os, 'ubuntu-26.04');
  assert.ok(calls.includes('canLaunchBrowser'));
});

test('launch_browser waits until the browser runs, by default', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  fakeVms();
  const result = await callTool(setupApp(), apiKey, 'launch_browser');
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent.status, 'running');
  assert.equal(await statusOf(user.workspaceId, result.structuredContent.browser_id), 'running');
});

test('launch_browser refuses a setting that is not allowed, with the REST API’s message', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  fakeVms();
  const result = await callTool(setupApp(), apiKey, 'launch_browser', { os: 'windows', wait: false });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^The os must be one of debian-13, ubuntu-26.04, fedora-44\./);
});

test('launch_browser over the launch rate says when to try again', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  await (
    await getDatabase()
  ).query(
    'INSERT INTO browser_launches(workspace_id,user_id,launched_timestamp) SELECT $1,$2,$3 FROM generate_series(1,$4)',
    [user.workspaceId, user.userId, Date.now() - 1000, MAX_BROWSER_LAUNCHES_PER_MINUTE]
  );
  const calls = fakeVms();
  const result = await callTool(setupApp(), apiKey, 'launch_browser', { wait: false });
  assert.equal(result.isError, true);
  assert.match(
    result.content[0].text,
    /^This workspace launched too many browsers in the last minute\..* Try again in \d+ seconds\.$/
  );
  assert.ok(!calls.includes('launchBrowser'));
});

test('suspend_browser and resume_browser move a browser from running to suspended and back', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const apiKey = await makeKey(user);
  const calls = fakeVms();
  const suspended = await callTool(setupApp(), apiKey, 'suspend_browser', { browser_id: browserId });
  assert.deepEqual(suspended.structuredContent, { browser_id: browserId, status: 'suspended' });
  assert.equal(await statusOf(user.workspaceId, browserId), 'suspended');
  const resumed = await callTool(setupApp(), apiKey, 'resume_browser', { browser_id: browserId });
  assert.deepEqual(resumed.structuredContent, { browser_id: browserId, status: 'running' });
  assert.equal(await statusOf(user.workspaceId, browserId), 'running');
  assert.ok(calls.includes('suspendBrowser') && calls.includes('resumeBrowser'));
});

test('suspend_browser and resume_browser say what status a browser in the wrong state is in', async () => {
  const user = await makeUser();
  const running = await makeBrowser(user);
  const apiKey = await makeKey(user);
  fakeVms();
  const result = await callTool(setupApp(), apiKey, 'resume_browser', { browser_id: running });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, `Only a suspended browser can be resumed. Browser ${running} is running.`);
});

test('configure_browser sets the proxy and hides its password', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const apiKey = await makeKey(user);
  const calls = fakeVms();
  const result = await callTool(setupApp(), apiKey, 'configure_browser', {
    browser_id: browserId,
    proxy: 'http://user:secret@proxy.example.com:8080'
  });
  assert.deepEqual(result.structuredContent, {
    browser_id: browserId,
    proxy: 'http://user:****@proxy.example.com:8080'
  });
  assert.ok(calls.includes('setProxy'));
  const cleared = await callTool(setupApp(), apiKey, 'configure_browser', { browser_id: browserId, proxy: null });
  assert.deepEqual(cleared.structuredContent, { browser_id: browserId, proxy: null });
});

test('configure_browser refuses a proxy URL that is not valid', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const apiKey = await makeKey(user);
  const calls = fakeVms();
  const result = await callTool(setupApp(), apiKey, 'configure_browser', { browser_id: browserId, proxy: 'ftp://x' });
  assert.equal(result.isError, true);
  assert.ok(!calls.includes('setProxy'));
});

test('terminate_browser ends the browser', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const apiKey = await makeKey(user);
  const calls = fakeVms();
  const result = await callTool(setupApp(), apiKey, 'terminate_browser', { browser_id: browserId });
  assert.deepEqual(result.structuredContent, { browser_id: browserId, status: 'terminated' });
  assert.ok(calls.includes('stopBrowser'));
  assert.equal(await statusOf(user.workspaceId, browserId), 'terminated');
});

// A key acts with its creator's rights, as in the REST API.
test('a User may not suspend, resume, configure, or terminate a browser someone else launched', async () => {
  const { owner, member } = await makeTeam();
  const browserId = await makeBrowser(owner);
  const apiKey = await makeKey(member);
  const calls = fakeVms();
  for (const [name, args] of [
    ['suspend_browser', {}],
    ['resume_browser', {}],
    ['configure_browser', { proxy: null }],
    ['terminate_browser', {}]
  ]) {
    const result = await callTool(setupApp(), apiKey, name, { browser_id: browserId, ...args });
    assert.equal(result.isError, true, name);
    assert.match(result.content[0].text, /^Only the creator of this browser, or an Admin, may /, name);
  }
  assert.deepEqual(calls, []);
  assert.equal(await statusOf(owner.workspaceId, browserId), 'running');
});

test('the write tools report a browser of another workspace as not found', async () => {
  const user = await makeUser();
  const other = await makeUser('other@example.com');
  const theirs = await makeBrowser(other);
  const apiKey = await makeKey(user);
  fakeVms();
  for (const [name, args] of [
    ['suspend_browser', {}],
    ['resume_browser', {}],
    ['configure_browser', { proxy: null }],
    ['terminate_browser', {}]
  ]) {
    const result = await callTool(setupApp(), apiKey, name, { browser_id: theirs, ...args });
    assert.equal(result.isError, true, name);
    assert.equal(result.content[0].text, 'Browser not found.', name);
  }
});
