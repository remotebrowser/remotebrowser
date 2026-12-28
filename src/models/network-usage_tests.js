import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PGLITE_DATA_DIR = 'memory://';

const {
  recordNetworkUsage,
  listNetworkUsageOverTime,
  listNetworkUsageByBrowser,
  sumNetworkUsage,

  MINUTE_MS
} = await import('./network-usage.js');
const { launchBrowserInstance, recordProvisionedBrowser, deleteBrowserInstance } = await import('./browsers.js');
const { findOrCreateUser } = await import('./users.js');
const { createWorkspace } = await import('./workspaces.js');
const { closeDatabase } = await import('../db/database.js');

test.afterEach(async () => closeDatabase());

const T0 = Date.UTC(2026, 11, 15, 10, 0);

const makeBrowser = async (internalBrowserId, existing) => {
  let workspaceId = existing?.workspaceId;
  let userId = existing?.userId;
  if (!workspaceId) {
    const owner = await findOrCreateUser({ email: 'owner@example.com' });
    userId = owner.data.id;
    workspaceId = (await createWorkspace({ name: 'Team', ownerId: userId })).data.workspaceId;
  }
  const launched = await launchBrowserInstance({ workspaceId, userId, browserName: internalBrowserId });
  const browserInstanceId = launched.data.browserInstanceId;
  await recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId, userId });
  return { workspaceId, userId, browserInstanceId, publicId: launched.data.publicId };
};

test('recordNetworkUsage adds only the growth of the running totals, per minute', async () => {
  const { workspaceId } = await makeBrowser('vm-a');

  assert.deepEqual((await recordNetworkUsage({ internalBrowserId: 'vm-a', rx: 1000, tx: 100, timestamp: T0 })).data, {
    rxBytes: 1000,
    txBytes: 100
  });
  await recordNetworkUsage({ internalBrowserId: 'vm-a', rx: 1500, tx: 150, timestamp: T0 + 30_000 });
  await recordNetworkUsage({ internalBrowserId: 'vm-a', rx: 4000, tx: 160, timestamp: T0 + MINUTE_MS + 5 });

  const usage = await listNetworkUsageOverTime({ workspaceId, from: T0, to: T0 + 10 * MINUTE_MS });
  assert.deepEqual(usage.data, [
    { timestamp: T0, rxBytes: 1500, txBytes: 150 },
    { timestamp: T0 + MINUTE_MS, rxBytes: 2500, txBytes: 10 }
  ]);
});

test('recordNetworkUsage counts a report read again only once', async () => {
  const { workspaceId } = await makeBrowser('vm-a');
  for (const rx of [1000, 2000, 1000, 2000, 3000]) {
    await recordNetworkUsage({ internalBrowserId: 'vm-a', rx, tx: 0, timestamp: T0 });
  }
  const usage = await listNetworkUsageOverTime({ workspaceId, from: T0, to: T0 + MINUTE_MS });
  assert.deepEqual(usage.data, [{ timestamp: T0, rxBytes: 3000, txBytes: 0 }]);
});

test('recordNetworkUsage ignores an unknown VM and refuses bad numbers', async () => {
  await makeBrowser('vm-a');
  assert.equal((await recordNetworkUsage({ internalBrowserId: 'vm-x', rx: 1, tx: 1, timestamp: T0 })).data, null);
  for (const bad of [-1, 1.5, Number.NaN, '5']) {
    assert.equal(
      (await recordNetworkUsage({ internalBrowserId: 'vm-a', rx: bad, tx: 0, timestamp: T0 })).error,
      'INVALID_USAGE'
    );
  }
  assert.equal(
    (await recordNetworkUsage({ internalBrowserId: '', rx: 1, tx: 1, timestamp: T0 })).error,
    'INVALID_USAGE'
  );
});

test('listNetworkUsageOverTime sums buckets and filters by browser', async () => {
  const a = await makeBrowser('vm-a');
  await makeBrowser('vm-b', a);
  await recordNetworkUsage({ internalBrowserId: 'vm-a', rx: 100, tx: 1, timestamp: T0 });
  await recordNetworkUsage({ internalBrowserId: 'vm-b', rx: 200, tx: 2, timestamp: T0 + 2 * MINUTE_MS });
  await recordNetworkUsage({ internalBrowserId: 'vm-b', rx: 500, tx: 5, timestamp: T0 + 12 * MINUTE_MS });

  const tenMinutes = await listNetworkUsageOverTime({
    workspaceId: a.workspaceId,
    from: T0,
    to: T0 + 60 * MINUTE_MS,
    bucketMs: 10 * MINUTE_MS
  });
  assert.deepEqual(tenMinutes.data, [
    { timestamp: T0, rxBytes: 300, txBytes: 3 },
    { timestamp: T0 + 10 * MINUTE_MS, rxBytes: 300, txBytes: 3 }
  ]);

  const onlyA = await listNetworkUsageOverTime({
    workspaceId: a.workspaceId,
    from: T0,
    to: T0 + 60 * MINUTE_MS,
    browserInstanceId: a.browserInstanceId
  });
  assert.deepEqual(onlyA.data, [{ timestamp: T0, rxBytes: 100, txBytes: 1 }]);

  const outside = await listNetworkUsageOverTime({
    workspaceId: a.workspaceId,
    from: T0 + MINUTE_MS,
    to: T0 + 2 * MINUTE_MS
  });
  assert.deepEqual(outside.data, []);
});

test('listNetworkUsageByBrowser ranks browsers and keeps the usage of a deleted one', async () => {
  const a = await makeBrowser('vm-a');
  const b = await makeBrowser('vm-b', a);
  await recordNetworkUsage({ internalBrowserId: 'vm-a', rx: 100, tx: 0, timestamp: T0 });
  await recordNetworkUsage({ internalBrowserId: 'vm-b', rx: 900, tx: 50, timestamp: T0 });
  await deleteBrowserInstance({ workspaceId: a.workspaceId, browserInstanceId: b.browserInstanceId });

  const ranked = await listNetworkUsageByBrowser({ workspaceId: a.workspaceId, from: T0, to: T0 + MINUTE_MS });
  assert.deepEqual(
    ranked.data.map((row) => [row.publicId, row.rxBytes, row.txBytes]),
    [
      [null, 900, 50],
      [a.publicId, 100, 0]
    ]
  );
});

test('sumNetworkUsage adds up the window, and is zero with no traffic', async () => {
  const a = await makeBrowser('vm-a');
  await makeBrowser('vm-b', a);
  await recordNetworkUsage({ internalBrowserId: 'vm-a', rx: 100, tx: 1, timestamp: T0 });
  await recordNetworkUsage({ internalBrowserId: 'vm-b', rx: 200, tx: 2, timestamp: T0 + MINUTE_MS });
  await recordNetworkUsage({ internalBrowserId: 'vm-b', rx: 500, tx: 5, timestamp: T0 + 2 * MINUTE_MS });

  const sum = await sumNetworkUsage({ workspaceId: a.workspaceId, from: T0, to: T0 + 2 * MINUTE_MS });
  assert.deepEqual(sum.data, { rxBytes: 300, txBytes: 3 });

  const onlyA = await sumNetworkUsage({
    workspaceId: a.workspaceId,
    from: T0,
    to: T0 + 2 * MINUTE_MS,
    browserInstanceId: a.browserInstanceId
  });
  assert.deepEqual(onlyA.data, { rxBytes: 100, txBytes: 1 });

  const empty = await sumNetworkUsage({ workspaceId: a.workspaceId, from: T0 - MINUTE_MS, to: T0 });
  assert.deepEqual(empty.data, { rxBytes: 0, txBytes: 0 });
});
