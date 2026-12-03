import { test, expect } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { signIn, useQemuVms } from './helpers.js';

// The MCP endpoint with the SDK's own client, the one AI assistants build on,
// against a real browser.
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

test('an MCP client lists and queries the browsers of its key’s workspace', async ({ page, request, baseURL }) => {
  await signIn(page, MCP_OWNER_EMAIL);
  const apiKey = await generateApiKey(page);
  const headers = { Authorization: `Bearer ${apiKey}` };

  const unauthorized = await request.post('/mcp', { data: {} });
  expect(unauthorized.status()).toBe(401);
  expect(unauthorized.headers()['www-authenticate']).toBe('Bearer');

  const client = await connect(baseURL, apiKey);
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name)).toEqual(['list_browsers', 'get_browser']);

  const launched = await request.post('/api/v1/browsers', { headers, data: { description: 'For MCP' } });
  const { browser_id: browserId } = await launched.json();

  const listed = await client.callTool({ name: 'list_browsers', arguments: {} });
  expect(listed.structuredContent.browsers.map((browser) => browser.browser_id)).toContain(browserId);

  await expect
    .poll(
      async () =>
        (await client.callTool({ name: 'get_browser', arguments: { browser_id: browserId } })).structuredContent
          ?.status,
      { timeout: 120000, intervals: [2000] }
    )
    .toBe('running');
  const got = await client.callTool({ name: 'get_browser', arguments: { browser_id: browserId } });
  expect(got.structuredContent).toEqual({
    browser_id: browserId,
    status: 'running',
    description: 'For MCP',
    os: 'debian-13',
    creation_timestamp: expect.any(Number)
  });

  const missing = await client.callTool({ name: 'get_browser', arguments: { browser_id: 'Bzzzzzz' } });
  expect(missing.isError).toBe(true);
  expect(missing.content[0].text).toBe('Browser not found.');

  expect((await request.delete(`/api/v1/browsers/${browserId}`, { headers })).status()).toBe(200);
  const after = await client.callTool({ name: 'list_browsers', arguments: {} });
  expect(after.structuredContent.browsers.map((browser) => browser.browser_id)).not.toContain(browserId);
  await client.close();
});
