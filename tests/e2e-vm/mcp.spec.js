import { test, expect } from '@playwright/test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { signIn, useQemuVms } from './helpers.js';

// The MCP endpoint with the SDK's own client, the one AI assistants build on,
// against a real browser. It speaks the 2026-07-28 protocol.
useQemuVms();

const MCP_OWNER_EMAIL = 'e2e-mcp-owner@example.com';

const generateApiKey = async (page) => {
  await page.goto('/api-keys/generate');
  await page.getByLabel('Name').fill('e2e-mcp');
  await page.getByRole('radio', { name: '1 hour' }).check();
  await page.getByRole('button', { name: 'Generate' }).click();
  return page.locator('.api-key-block').getAttribute('data-copy-value');
};

const connect = async (baseURL, apiKey) => {
  const client = new Client({ name: 'e2e', version: '1.0.0' });
  const headers = { Authorization: `Bearer ${apiKey}` };
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp', baseURL), { requestInit: { headers } }));
  return client;
};

const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return result.structuredContent;
};

test('an MCP client manages a browser from launch to terminate', async ({ page, request, baseURL }) => {
  await signIn(page, MCP_OWNER_EMAIL);
  const apiKey = await generateApiKey(page);

  const unauthorized = await request.post('/mcp', { data: {} });
  expect(unauthorized.status()).toBe(401);
  expect(unauthorized.headers()['www-authenticate']).toBe('Bearer');

  const client = await connect(baseURL, apiKey);
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual([
    'list_browsers',
    'get_browser',
    'launch_browser',
    'suspend_browser',
    'resume_browser',
    'configure_browser',
    'terminate_browser'
  ]);

  // Waits until the VM runs, so the next call can use it.
  const { browser_id: browserId, status } = await call(client, 'launch_browser', { description: 'For MCP' });
  expect(status).toBe('running');
  expect((await call(client, 'list_browsers')).browsers.map((browser) => browser.browser_id)).toContain(browserId);
  expect(await call(client, 'get_browser', { browser_id: browserId })).toEqual({
    browser_id: browserId,
    status: 'running',
    description: 'For MCP',
    os: 'debian-13',
    creation_timestamp: expect.any(Number),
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
