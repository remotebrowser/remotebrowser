import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { routes } = await import('./index.js');
const { createApiKey } = await import('../../models/apikeys.js');
const { createOauthRequest, decideOauthRequest, redeemOauthCode } = await import('../../models/oauth.js');
const { createDeviceAuthorization, decideDeviceAuthorization, pollDeviceAuthorization } =
  await import('../../models/cli.js');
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
const { setPageConnector, connectPlaywright, closePageSessions } = await import('./page.js');

test.afterEach(async () => {
  await closePageSessions();
  setPageConnector(connectPlaywright);
  setVmClient(createVmClient());
  await closeDatabase();
});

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

const fakePage = () => {
  const connections = [];
  setPageConnector(async ({ cdpUrl, onDisconnect }) => {
    const connection = { cdpUrl, calls: [], closed: false, drop: onDisconnect };
    connections.push(connection);
    return {
      call: async (name, args) => {
        connection.calls.push({ name, args });
        return { content: [{ type: 'text', text: `${name} ran` }] };
      },
      close: async () => {
        connection.closed = true;
      }
    };
  });
  return connections;
};

const CDP_URL = 'ws://127.0.0.1:9222/devtools/browser/abc';

const REVIEWED_PAGE_TOOL_INPUTS = {
  browser_navigate: ['url'],
  browser_navigate_back: [],
  browser_snapshot: ['boxes', 'depth', 'target'],
  browser_find: ['maxResults', 'regex', 'text'],
  browser_click: ['button', 'doubleClick', 'element', 'modifiers', 'target'],
  browser_hover: ['element', 'target'],
  browser_drag: ['endElement', 'endTarget', 'startElement', 'startTarget'],
  browser_type: ['element', 'slowly', 'submit', 'target', 'text'],
  browser_fill_form: ['fields'],
  browser_select_option: ['element', 'target', 'values'],
  browser_press_key: ['key'],
  browser_wait_for: ['text', 'textGone', 'time'],
  browser_tabs: ['action', 'index', 'url'],
  browser_handle_dialog: ['accept', 'promptText']
};

const statusOf = async (workspaceId, publicId) =>
  (await getBrowserInstanceByPublicId({ workspaceId, publicId })).data?.status;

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

const makeApiKey = async ({ workspaceId, userId }) =>
  (await createApiKey({ workspaceId, userId, name: 'test', expiration: '1d' })).data.apiKey;

const makeMcpToken = async ({ workspaceId, userId }) => {
  const clientId = 'https://client.example/metadata.json';
  const redirectUri = 'http://127.0.0.1:9999/callback';
  const codeVerifier = 'v'.repeat(43);
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const request = await createOauthRequest({ clientId, clientName: 'Test', redirectUri, state: 's', codeChallenge });
  const decided = await decideOauthRequest({ requestKey: request.data.requestKey, approve: true, userId, workspaceId });
  const redeemed = await redeemOauthCode({ code: decided.data.code, clientId, redirectUri, codeVerifier });
  return redeemed.data.token;
};

const makeCliToken = async ({ workspaceId, userId }) => {
  const started = await createDeviceAuthorization({});
  await decideDeviceAuthorization({ userCode: started.data.userCode, approve: true, userId, workspaceId });
  return (await pollDeviceAuthorization({ deviceCode: started.data.deviceCode })).data.token;
};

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
const post = (app, body, { token, headers = {} } = {}) =>
  app.request('/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept': 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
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

const rpc = async (app, token, method, params = {}) => {
  const res = await post(app, { jsonrpc: '2.0', id: 1, method, params }, { token });
  assert.equal(res.status, 200);
  return (await readReply(res)).result;
};

const callTool = (app, token, name, args = {}) => rpc(app, token, 'tools/call', { name, arguments: args });

// The 2026-07-28 protocol has no initialize: every request carries its version
// and client info, as Claude Code sends them.
const MODERN = '2026-07-28';
const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0.0' },
  'io.modelcontextprotocol/clientCapabilities': {}
};

const modernRpc = async (app, token, method, params = {}) => {
  const res = await post(
    app,
    { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: modernMeta } },
    {
      token,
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

const neverResolves = () => new Promise(() => {});

test('POST /mcp answers 401 with a challenge that points to the login metadata', async () => {
  const app = setupApp();
  for (const token of [undefined, 'sk-rb-v1-nope']) {
    const res = await post(app, INITIALIZE, { token });
    assert.equal(res.status, 401);
    assert.equal(
      res.headers.get('www-authenticate'),
      'Bearer resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"'
    );
  }
});

test('POST /mcp refuses an API key and a CLI token', async () => {
  const user = await makeUser();
  const app = setupApp();
  for (const token of [await makeApiKey(user), await makeCliToken(user)]) {
    const res = await post(app, INITIALIZE, { token });
    assert.equal(res.status, 401);
    assert.equal(
      res.headers.get('www-authenticate'),
      'Bearer resource_metadata="http://localhost/.well-known/oauth-protected-resource/mcp"'
    );
  }
});

test('POST /mcp refuses a request from another origin', async () => {
  const user = await makeUser();
  const token = await makeMcpToken(user);
  const res = await post(setupApp(), INITIALIZE, { token, headers: { origin: 'https://evil.example' } });
  assert.equal(res.status, 403);
});

test('POST /mcp accepts a request from its own origin', async () => {
  const user = await makeUser();
  const token = await makeMcpToken(user);
  const res = await post(setupApp(), INITIALIZE, { token, headers: { origin: 'http://localhost' } });
  assert.equal(res.status, 200);
});

test('GET and DELETE /mcp answer 405, as the server keeps no stream or session', async () => {
  const user = await makeUser();
  const token = await makeMcpToken(user);
  const app = setupApp();
  for (const method of ['GET', 'DELETE']) {
    const res = await app.request('/mcp', { method, headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get('allow'), 'POST');
  }
});

test('initialize names the server and offers tools, with no session', async () => {
  const user = await makeUser();
  const token = await makeMcpToken(user);
  const res = await post(setupApp(), INITIALIZE, { token });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('mcp-session-id'), null);
  const { result } = await readReply(res);
  assert.equal(result.serverInfo.name, 'remotebrowser');
  assert.ok(result.capabilities.tools);
});

test('tools/list offers the browser tools, with hints that say which ones change or end a browser', async () => {
  const user = await makeUser();
  const token = await makeMcpToken(user);
  const { tools } = await rpc(setupApp(), token, 'tools/list');
  const hints = Object.fromEntries(
    tools.filter((tool) => !REVIEWED_PAGE_TOOL_INPUTS[tool.name]).map((tool) => [tool.name, tool.annotations])
  );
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
    // A page tool answers with Playwright's text, which has no fixed shape.
    if (!tool.name.startsWith('browser_')) assert.ok(tool.outputSchema, tool.name);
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
  const token = await makeMcpToken(user);
  const result = await callTool(setupApp(), token, 'list_browsers');
  assert.notEqual(result.isError, true);
  const listed = result.structuredContent.browsers;
  assert.deepEqual(listed.map((browser) => browser.browser_id).sort(), [running, starting].sort());
  const qa = listed.find((browser) => browser.browser_id === running);
  assert.equal(qa.status, 'running');
  assert.equal(qa.description, 'For QA testing');
  assert.equal(qa.os, 'debian-13');
  assert.equal(typeof qa.creation_timestamp, 'number');
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
});

test('get_browser returns the browser, in any status', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser({ ...user, status: 'suspended', description: 'Kept' });
  const token = await makeMcpToken(user);
  const result = await callTool(setupApp(), token, 'get_browser', { browser_id: browserId });
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent.browser_id, browserId);
  assert.equal(result.structuredContent.status, 'suspended');
  assert.equal(result.structuredContent.description, 'Kept');
});

test('get_browser reports a browser of another workspace as not found', async () => {
  const user = await makeUser();
  const other = await makeUser('other@example.com');
  const browserId = await makeBrowser(other);
  const token = await makeMcpToken(user);
  const result = await callTool(setupApp(), token, 'get_browser', { browser_id: browserId });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'Browser not found.');
});

test('get_browser without a browser_id is a tool error the model can fix', async () => {
  const user = await makeUser();
  const token = await makeMcpToken(user);
  const result = await callTool(setupApp(), token, 'get_browser', {});
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /browser_id/);
});

test('a client on the 2026-07-28 protocol discovers the server without a fallback', async () => {
  const user = await makeUser();
  const token = await makeMcpToken(user);
  const result = await modernRpc(setupApp(), token, 'server/discover');
  assert.ok(result.supportedVersions.includes(MODERN));
  assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'remotebrowser');
  assert.ok(result.capabilities.tools);
});

test('a client on the 2026-07-28 protocol calls a tool', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  const result = await modernRpc(setupApp(), token, 'tools/call', {
    name: 'get_browser',
    arguments: { browser_id: browserId }
  });
  assert.equal(result.structuredContent.browser_id, browserId);
});

test('get_browser includes the proxy, with its password hidden', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  fakeVms();
  await callTool(setupApp(), token, 'configure_browser', {
    browser_id: browserId,
    proxy: 'http://user:secret@proxy.example.com:8080'
  });
  const result = await callTool(setupApp(), token, 'get_browser', { browser_id: browserId });
  assert.equal(result.structuredContent.proxy, 'http://user:****@proxy.example.com:8080');
});

test('launch_browser launches a browser in the key’s workspace, with its settings', async () => {
  const user = await makeUser();
  const token = await makeMcpToken(user);
  const calls = fakeVms({ launchBrowser: neverResolves });
  const result = await callTool(setupApp(), token, 'launch_browser', {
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
  const token = await makeMcpToken(user);
  fakeVms();
  const result = await callTool(setupApp(), token, 'launch_browser');
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(result.structuredContent.status, 'running');
  assert.equal(await statusOf(user.workspaceId, result.structuredContent.browser_id), 'running');
});

test('launch_browser refuses a setting that is not allowed, with the REST API’s message', async () => {
  const user = await makeUser();
  const token = await makeMcpToken(user);
  fakeVms();
  const result = await callTool(setupApp(), token, 'launch_browser', { os: 'windows', wait: false });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /^The os must be one of debian-13, ubuntu-26.04, fedora-44\./);
});

test('launch_browser over the launch rate says when to try again', async () => {
  const user = await makeUser();
  const token = await makeMcpToken(user);
  await (
    await getDatabase()
  ).query(
    'INSERT INTO browser_launches(workspace_id,user_id,launched_timestamp) SELECT $1,$2,$3 FROM generate_series(1,$4)',
    [user.workspaceId, user.userId, Date.now() - 1000, MAX_BROWSER_LAUNCHES_PER_MINUTE]
  );
  const calls = fakeVms();
  const result = await callTool(setupApp(), token, 'launch_browser', { wait: false });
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
  const token = await makeMcpToken(user);
  const calls = fakeVms();
  const suspended = await callTool(setupApp(), token, 'suspend_browser', { browser_id: browserId });
  assert.deepEqual(suspended.structuredContent, { browser_id: browserId, status: 'suspended' });
  assert.equal(await statusOf(user.workspaceId, browserId), 'suspended');
  const resumed = await callTool(setupApp(), token, 'resume_browser', { browser_id: browserId });
  assert.deepEqual(resumed.structuredContent, { browser_id: browserId, status: 'running' });
  assert.equal(await statusOf(user.workspaceId, browserId), 'running');
  assert.ok(calls.includes('suspendBrowser') && calls.includes('resumeBrowser'));
});

test('suspend_browser and resume_browser say what status a browser in the wrong state is in', async () => {
  const user = await makeUser();
  const running = await makeBrowser(user);
  const token = await makeMcpToken(user);
  fakeVms();
  const result = await callTool(setupApp(), token, 'resume_browser', { browser_id: running });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, `Only a suspended browser can be resumed. Browser ${running} is running.`);
});

test('configure_browser sets the proxy and hides its password', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  const calls = fakeVms();
  const result = await callTool(setupApp(), token, 'configure_browser', {
    browser_id: browserId,
    proxy: 'http://user:secret@proxy.example.com:8080'
  });
  assert.deepEqual(result.structuredContent, {
    browser_id: browserId,
    proxy: 'http://user:****@proxy.example.com:8080'
  });
  assert.ok(calls.includes('setProxy'));
  const cleared = await callTool(setupApp(), token, 'configure_browser', { browser_id: browserId, proxy: null });
  assert.deepEqual(cleared.structuredContent, { browser_id: browserId, proxy: null });
});

test('configure_browser refuses a proxy URL that is not valid', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  const calls = fakeVms();
  const result = await callTool(setupApp(), token, 'configure_browser', { browser_id: browserId, proxy: 'ftp://x' });
  assert.equal(result.isError, true);
  assert.ok(!calls.includes('setProxy'));
});

test('terminate_browser ends the browser', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  const calls = fakeVms();
  const result = await callTool(setupApp(), token, 'terminate_browser', { browser_id: browserId });
  assert.deepEqual(result.structuredContent, { browser_id: browserId, status: 'terminated' });
  assert.ok(calls.includes('stopBrowser'));
  assert.equal(await statusOf(user.workspaceId, browserId), 'terminated');
});

test('a User may not suspend, resume, configure, or terminate a browser someone else launched', async () => {
  const { owner, member } = await makeTeam();
  const browserId = await makeBrowser(owner);
  const token = await makeMcpToken(member);
  const calls = fakeVms();
  for (const [name, args] of [
    ['suspend_browser', {}],
    ['resume_browser', {}],
    ['configure_browser', { proxy: null }],
    ['terminate_browser', {}]
  ]) {
    const result = await callTool(setupApp(), token, name, { browser_id: browserId, ...args });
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
  const token = await makeMcpToken(user);
  fakeVms();
  for (const [name, args] of [
    ['suspend_browser', {}],
    ['resume_browser', {}],
    ['configure_browser', { proxy: null }],
    ['terminate_browser', {}]
  ]) {
    const result = await callTool(setupApp(), token, name, { browser_id: theirs, ...args });
    assert.equal(result.isError, true, name);
    assert.equal(result.content[0].text, 'Browser not found.', name);
  }
});

test('browser_navigate opens the URL in the browser, over its CDP URL', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  fakeVms({ resolveCdpUrl: async () => CDP_URL });
  const connections = fakePage();
  const result = await callTool(setupApp(), token, 'browser_navigate', {
    browser_id: browserId,
    url: 'https://example.com/'
  });
  assert.notEqual(result.isError, true);
  assert.equal(result.content[0].text, 'browser_navigate ran');
  assert.equal(connections.length, 1);
  assert.equal(connections[0].cdpUrl, CDP_URL);
  assert.deepEqual(connections[0].calls, [{ name: 'browser_navigate', args: { url: 'https://example.com/' } }]);
});

test('page tools keep one connection per browser, as element refs live only as long as it', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  fakeVms({ resolveCdpUrl: async () => CDP_URL });
  const connections = fakePage();
  const app = setupApp();
  await callTool(app, token, 'browser_navigate', { browser_id: browserId, url: 'https://example.com/' });
  await callTool(app, token, 'browser_snapshot', { browser_id: browserId });
  assert.equal(connections.length, 1);
  assert.deepEqual(
    connections[0].calls.map((call) => call.name),
    ['browser_navigate', 'browser_snapshot']
  );
});

test('page tools connect again after the connection drops', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  fakeVms({ resolveCdpUrl: async () => CDP_URL });
  const connections = fakePage();
  const app = setupApp();
  await callTool(app, token, 'browser_snapshot', { browser_id: browserId });
  connections[0].drop();
  await callTool(app, token, 'browser_snapshot', { browser_id: browserId });
  assert.equal(connections.length, 2);
});

test('browser_snapshot never passes a file name, so nothing is written on the server', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  fakeVms({ resolveCdpUrl: async () => CDP_URL });
  const connections = fakePage();
  await callTool(setupApp(), token, 'browser_snapshot', {
    browser_id: browserId,
    filename: '/etc/cron.d/job',
    depth: 3
  });
  assert.deepEqual(connections[0].calls, [{ name: 'browser_snapshot', args: { depth: 3 } }]);
});

test('page tools say what to do when the browser is not running', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser({ ...user, status: 'suspended' });
  const token = await makeMcpToken(user);
  fakeVms({ resolveCdpUrl: async () => CDP_URL });
  const connections = fakePage();
  const result = await callTool(setupApp(), token, 'browser_snapshot', { browser_id: browserId });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, `Browser ${browserId} is suspended. Resume it first.`);
  assert.equal(connections.length, 0);
});

test('page tools report a browser of another workspace as not found', async () => {
  const user = await makeUser();
  const other = await makeUser('other@example.com');
  const theirs = await makeBrowser(other);
  const token = await makeMcpToken(user);
  fakeVms({ resolveCdpUrl: async () => CDP_URL });
  const connections = fakePage();
  for (const [name, args] of [
    ['browser_navigate', { url: 'https://example.com/' }],
    ['browser_snapshot', {}]
  ]) {
    const result = await callTool(setupApp(), token, name, { browser_id: theirs, ...args });
    assert.equal(result.isError, true, name);
    assert.equal(result.content[0].text, 'Browser not found.', name);
  }
  assert.equal(connections.length, 0);
});

test('page tools report a browser they cannot reach', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  fakeVms({ resolveCdpUrl: async () => null });
  fakePage();
  const result = await callTool(setupApp(), token, 'browser_snapshot', { browser_id: browserId });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, `Unable to reach browser ${browserId}. Please try again.`);
});

test('page tools let any member of a shared workspace use its browsers, as the web app does', async () => {
  const { owner, member } = await makeTeam();
  const ownersBrowser = await makeBrowser(owner);
  const token = await makeMcpToken(member);
  fakeVms({ resolveCdpUrl: async () => CDP_URL });
  const connections = fakePage();
  const result = await callTool(setupApp(), token, 'browser_snapshot', { browser_id: ownersBrowser });
  assert.notEqual(result.isError, true);
  assert.equal(connections.length, 1);
});

test('tools/list offers only the allowed page tools with reviewed inputs, so a new Playwright input fails until it is reviewed', async () => {
  const user = await makeUser();
  const token = await makeMcpToken(user);
  const { tools } = await rpc(setupApp(), token, 'tools/list');
  const pageTools = tools.filter((tool) => tool.name.startsWith('browser_'));
  const fields = Object.fromEntries(
    pageTools.map((tool) => [
      tool.name,
      Object.keys(tool.inputSchema.properties)
        .filter((name) => name !== 'browser_id')
        .sort()
    ])
  );
  assert.deepEqual(fields, REVIEWED_PAGE_TOOL_INPUTS);
  for (const tool of pageTools) {
    assert.ok(tool.inputSchema.required.includes('browser_id'), tool.name);
    assert.ok(tool.description, tool.name);
    assert.equal(tool.annotations.openWorldHint, true, tool.name);
  }
});

test('browser_click acts on a ref from the snapshot before it, on the same connection', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  fakeVms({ resolveCdpUrl: async () => CDP_URL });
  const connections = fakePage();
  const app = setupApp();
  await callTool(app, token, 'browser_snapshot', { browser_id: browserId });
  const result = await callTool(app, token, 'browser_click', {
    browser_id: browserId,
    target: 'e3',
    element: 'Go next'
  });
  assert.notEqual(result.isError, true);
  assert.equal(connections.length, 1);
  assert.deepEqual(connections[0].calls[1], { name: 'browser_click', args: { target: 'e3', element: 'Go next' } });
});

test('browser_tabs never opens an isolated context, which would be a browser of its own', async () => {
  const user = await makeUser();
  const browserId = await makeBrowser(user);
  const token = await makeMcpToken(user);
  fakeVms({ resolveCdpUrl: async () => CDP_URL });
  const connections = fakePage();
  await callTool(setupApp(), token, 'browser_tabs', {
    browser_id: browserId,
    action: 'new',
    url: 'https://example.com/',
    isolatedContext: 'other'
  });
  assert.deepEqual(connections[0].calls, [
    { name: 'browser_tabs', args: { action: 'new', url: 'https://example.com/' } }
  ]);
});
