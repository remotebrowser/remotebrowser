import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PGLITE_DATA_DIR = 'memory://';

const { recordGuestEvent } = await import('./network-usage.js');
const { listNetworkUsageOverTime, MINUTE_MS } = await import('./models/network-usage.js');
const { launchBrowserInstance, recordProvisionedBrowser } = await import('./models/browsers.js');
const { findOrCreateUser } = await import('./models/users.js');
const { createWorkspace } = await import('./models/workspaces.js');
const { closeDatabase } = await import('./db/database.js');

test.afterEach(async () => closeDatabase());

const NOW = Date.UTC(2026, 11, 15, 10, 30);

const makeBrowser = async () => {
  const owner = await findOrCreateUser({ email: 'owner@example.com' });
  const userId = owner.data.id;
  const workspaceId = (await createWorkspace({ name: 'Team', ownerId: userId })).data.workspaceId;
  const launched = await launchBrowserInstance({ workspaceId, userId, browserName: 'b' });
  await recordProvisionedBrowser({
    workspaceId,
    browserInstanceId: launched.data.browserInstanceId,
    internalBrowserId: 'vm-a',
    userId
  });
  return workspaceId;
};

const usage = (workspaceId) =>
  listNetworkUsageOverTime({ workspaceId, from: NOW - 60 * MINUTE_MS, to: NOW + 60 * MINUTE_MS });

test('recordGuestEvent puts a net-usage report in the minute of its time', async () => {
  const workspaceId = await makeBrowser();
  const time = new Date(NOW - 5 * MINUTE_MS).toISOString();
  await recordGuestEvent('vm-a', { event: 'net-usage', time, rx: 70, tx: 7 }, NOW);
  assert.deepEqual((await usage(workspaceId)).data, [{ timestamp: NOW - 5 * MINUTE_MS, rxBytes: 70, txBytes: 7 }]);
});

test('recordGuestEvent puts a report from the future, or with no time, in the current minute', async () => {
  const workspaceId = await makeBrowser();
  await recordGuestEvent(
    'vm-a',
    { event: 'net-usage', time: new Date(NOW + 9 * MINUTE_MS).toISOString(), rx: 1, tx: 0 },
    NOW
  );
  await recordGuestEvent('vm-a', { event: 'net-usage', time: 'soon', rx: 3, tx: 0 }, NOW);
  assert.deepEqual((await usage(workspaceId)).data, [{ timestamp: NOW, rxBytes: 3, txBytes: 0 }]);
});

test('recordGuestEvent ignores other events and throws on a bad report', async () => {
  await makeBrowser();
  await recordGuestEvent('vm-a', { event: 'connected', time: new Date(NOW).toISOString() }, NOW);
  await assert.rejects(
    recordGuestEvent('vm-a', { event: 'net-usage', time: new Date(NOW).toISOString(), rx: 'x', tx: 0 }, NOW),
    /INVALID_USAGE/
  );
});
