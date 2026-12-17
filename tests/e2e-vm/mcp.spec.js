import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { test, expect } from '@playwright/test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { signIn, useQemuVms } from './helpers.js';

useQemuVms();

const MCP_OWNER_EMAIL = 'e2e-mcp-owner@example.com';

const connect = async (baseURL, token) => {
  const client = new Client({ name: 'e2e', version: '1.0.0' });
  const headers = { Authorization: `Bearer ${token}` };
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', baseURL), { requestInit: { headers } }));
  return client;
};

// What an MCP client does: sign in through the browser and redeem the code.
const mcpLogin = async (page, baseURL) => {
  const server = createServer((req, res) => {
    if (req.url === '/client.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ client_id: clientId, client_name: 'e2e', redirect_uris: [redirectUri] }));
      return;
    }
    res.end('You can close this tab.');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const clientId = `${origin}/client.json`;
  const redirectUri = `${origin}/callback`;
  const resource = new URL('/mcp', baseURL).toString();
  const verifier = randomBytes(32).toString('base64url');
  try {
    const authorize = new URL('/oauth/authorize', baseURL);
    authorize.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      state: 'e2e',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource
    }).toString();
    await page.goto(authorize.toString());
    await page.getByRole('button', { name: 'Connect' }).click();
    await page.waitForURL(`${redirectUri}?**`);
    const code = new URL(page.url()).searchParams.get('code');
    const issued = await fetch(new URL('/oauth/token', baseURL), {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
        resource
      })
    });
    return (await issued.json()).access_token;
  } finally {
    server.close();
  }
};

const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return result.structuredContent;
};

test('an MCP client manages a browser from launch to terminate', async ({ page, request, baseURL }) => {
  await signIn(page, MCP_OWNER_EMAIL);
  const token = await mcpLogin(page, baseURL);

  const unauthorized = await request.post('/mcp', { data: {} });
  expect(unauthorized.status()).toBe(401);
  expect(unauthorized.headers()['www-authenticate']).toBe(
    `Bearer resource_metadata="${baseURL}/.well-known/oauth-protected-resource/mcp"`
  );

  const client = await connect(baseURL, token);
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual([
    'list_browsers',
    'get_browser',
    'launch_browser',
    'suspend_browser',
    'resume_browser',
    'configure_browser',
    'terminate_browser',
    'browser_handle_dialog',
    'browser_find',
    'browser_fill_form',
    'browser_press_key',
    'browser_type',
    'browser_navigate',
    'browser_navigate_back',
    'browser_snapshot',
    'browser_click',
    'browser_drag',
    'browser_hover',
    'browser_select_option',
    'browser_tabs',
    'browser_wait_for'
  ]);

  const { browser_id: browserId, status } = await call(client, 'launch_browser', { description: 'For MCP' });
  expect(status).toBe('running');
  expect((await call(client, 'list_browsers')).browsers.map((browser) => browser.browser_id)).toContain(browserId);
  expect(await call(client, 'get_browser', { browser_id: browserId })).toEqual({
    browser_id: browserId,
    status: 'running',
    description: 'For MCP',
    os: 'debian-13',
    creation_timestamp: expect.any(Number),
    tags: [],
    proxy: null
  });

  expect(await call(client, 'suspend_browser', { browser_id: browserId })).toEqual({
    browser_id: browserId,
    status: 'suspended'
  });
  const notRunning = await client.callTool({
    name: 'configure_browser',
    arguments: { browser_id: browserId, proxy: null }
  });
  expect(notRunning.isError).toBe(true);
  expect(notRunning.content[0].text).toBe(
    `Only a running browser can be configured. Browser ${browserId} is suspended.`
  );
  expect(await call(client, 'resume_browser', { browser_id: browserId })).toEqual({
    browser_id: browserId,
    status: 'running'
  });
  expect(await call(client, 'configure_browser', { browser_id: browserId, proxy: null })).toEqual({
    browser_id: browserId,
    proxy: null
  });

  expect(await call(client, 'terminate_browser', { browser_id: browserId })).toEqual({
    browser_id: browserId,
    status: 'terminated'
  });
  expect((await call(client, 'list_browsers')).browsers.map((browser) => browser.browser_id)).not.toContain(browserId);
  await client.close();
});
