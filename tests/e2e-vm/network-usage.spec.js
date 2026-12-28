import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { generateApiKey, listBrowserVms, machinesDir, signIn, useQemuVms } from './helpers.js';

// Needs the internet to load a page. See docs/vm.md#network-usage for the data flow.
useQemuVms();

const OWNER_EMAIL = 'e2e-network-usage-owner@example.com';

const openCdp = async (baseURL, browserId, apiKey) => {
  const { WebSocket } = await import('ws');
  return new Promise((resolve, reject) => {
    const url = new URL(`/api/v1/browsers/${browserId}/cdp`, baseURL.replace(/^http/, 'ws'));
    const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` }, maxPayload: 64 << 20 });
    socket.once('open', () => resolve(socket));
    socket.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    socket.once('error', reject);
  });
};

const cdpClient = (socket) => {
  let nextId = 1;
  const pending = new Map();
  socket.on('message', (data) => {
    const message = JSON.parse(String(data));
    const waiter = pending.get(message.id);
    if (waiter) {
      pending.delete(message.id);
      message.error ? waiter.reject(new Error(message.error.message)) : waiter.resolve(message.result);
    }
  });
  return (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
};

// The running totals in the last net-usage line, or zeros before the first.
const lastUsage = () => {
  const [vm] = listBrowserVms();
  let text = '';
  try {
    text = readFileSync(join(machinesDir, vm, 'cdp.log'), 'utf8');
  } catch {
    return { rx: 0, tx: 0 };
  }
  const reports = text
    .split('\n')
    .filter((line) => line.includes('"net-usage"'))
    .map((line) => JSON.parse(line));
  return reports.at(-1) ?? { rx: 0, tx: 0 };
};

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a page load counts as network usage, and the host’s own CDP traffic does not', async ({
  page,
  request,
  baseURL
}) => {
  test.setTimeout(300000);
  await signIn(page, OWNER_EMAIL);
  const apiKey = await generateApiKey(page, 'e2e-network-usage');
  const headers = { Authorization: `Bearer ${apiKey}` };
  const launched = await request.post('/api/v1/browsers', { headers });
  expect(launched.status()).toBe(200);
  const { browser_id: browserId } = await launched.json();

  let socket;
  await expect
    .poll(
      async () => {
        try {
          socket = await openCdp(baseURL, browserId, apiKey);
          return true;
        } catch (error) {
          return String(error);
        }
      },
      { timeout: 150000 }
    )
    .toBe(true);
  const send = cdpClient(socket);
  const { targetInfos } = await send('Target.getTargets');
  const tab = targetInfos.find((target) => target.type === 'page');
  const { sessionId } = await send('Target.attachToTarget', { targetId: tab.targetId, flatten: true });

  // 40 MB over CDP, which comes from the host, through the guest's eth0.
  const before = lastUsage();
  for (let i = 0; i < 8; i += 1) {
    await send('Runtime.evaluate', { expression: "'x'.repeat(5e6)", returnByValue: true }, sessionId);
  }
  // Longer than the guest's 5 s between reads.
  await pause(12000);
  const afterCdp = lastUsage();
  expect(afterCdp.rx - before.rx).toBeLessThan(2e6);
  expect(afterCdp.tx - before.tx).toBeLessThan(2e6);

  await send('Page.navigate', { url: 'https://example.com/' }, sessionId);
  await expect.poll(() => lastUsage().rx - afterCdp.rx, { timeout: 60000 }).toBeGreaterThan(500);
  socket.close();

  // The app reads cdp.log every 2 s, and the dashboard shows the browser.
  await expect
    .poll(
      async () => {
        await page.goto('/usage?range=1h');
        return page.locator('.usage-browsers').getByRole('link').count();
      },
      { timeout: 30000 }
    )
    .toBe(1);
  await page.locator('.usage-browsers').getByRole('link').click();
  await expect(page).toHaveURL(new RegExp(`/browsers/${browserId}/usage`));
  await expect(page.locator('.usage-stats dd').first()).not.toHaveText('0 kB');
});
