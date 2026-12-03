import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

// Set before anything pulls in ../../config, which freezes what it read.
process.env.PGLITE_DATA_DIR = 'memory://';

const { routes } = await import('./index.js');
const { createApiKey } = await import('../../models/apikeys.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { ensurePersonalWorkspace } = await import('../../models/workspaces.js');
const { launchBrowserInstance, recordProvisionedBrowser, updateBrowserInstanceStatus } =
  await import('../../models/browsers.js');
const { closeDatabase } = await import('../../db/database.js');

test.afterEach(async () => {
  await closeDatabase();
});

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

const rpc = async (app, apiKey, method, params = {}) => {
  const res = await post(app, { jsonrpc: '2.0', id: 1, method, params }, { apiKey });
  assert.equal(res.status, 200);
  return (await res.json()).result;
};

const callTool = (app, apiKey, name, args = {}) => rpc(app, apiKey, 'tools/call', { name, arguments: args });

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
  const { result } = await res.json();
  assert.equal(result.serverInfo.name, 'remotebrowser');
  assert.ok(result.capabilities.tools);
});

// Pins the tool contract that clients and prompts rely on.
test('tools/list offers the read-only browser tools', async () => {
  const user = await makeUser();
  const apiKey = await makeKey(user);
  const { tools } = await rpc(setupApp(), apiKey, 'tools/list');
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['list_browsers', 'get_browser']
  );
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true, tool.name);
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
