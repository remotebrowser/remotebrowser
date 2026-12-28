import test from 'node:test';
import assert from 'node:assert/strict';

const { nextBrowserStatus, createBrowserMonitors, removeStuckBrowsers, stopDeletedBrowsers, STUCK_BROWSERS_PER_RUN } =
  await import('./browser.js');
const { consola } = await import('consola/basic');
consola.level = -999;

test('nextBrowserStatus moves starting to running once the CDP connection succeeds', () => {
  assert.equal(nextBrowserStatus({ currentStatus: 'starting', cdpConnected: true }), 'running');
});

test('nextBrowserStatus leaves a not-yet-provisioned starting instance alone on failure', () => {
  // A freshly launched browser has no CDP endpoint to dial yet - failing here
  // just means "still starting", not "dead".
  assert.equal(nextBrowserStatus({ currentStatus: 'starting', cdpConnected: false }), null);
});

// null, not 'running': the value would not actually change. Returning null
// here is what tells the caller to skip the write entirely instead of writing
// the same status on every healthy poll.
test('nextBrowserStatus makes no write when a running instance is still healthy', () => {
  assert.equal(nextBrowserStatus({ currentStatus: 'running', cdpConnected: true }), null);
});

test('nextBrowserStatus demotes running to error once the CDP connection fails', () => {
  assert.equal(nextBrowserStatus({ currentStatus: 'running', cdpConnected: false }), 'error');
});

test('nextBrowserStatus recovers an error instance back to running if it answers again', () => {
  assert.equal(nextBrowserStatus({ currentStatus: 'error', cdpConnected: true }), 'running');
});

test('nextBrowserStatus gives up on an error instance that still cannot be reached', () => {
  assert.equal(nextBrowserStatus({ currentStatus: 'error', cdpConnected: false }), 'terminated');
});

test('nextBrowserStatus never revives a terminated instance', () => {
  assert.equal(nextBrowserStatus({ currentStatus: 'terminated', cdpConnected: true }), null);
  assert.equal(nextBrowserStatus({ currentStatus: 'terminated', cdpConnected: false }), null);
});

const waitFor = async (predicate, { timeoutMs = 2000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
};

// A fake worker per spawn; tests drive its callbacks by hand.
const setup = (overrides = {}) => {
  const spawned = [];
  const statuses = [];
  const registry = createBrowserMonitors({
    createMonitor: (options) => {
      const fake = { ...options, stopped: false, stop: async () => void (fake.stopped = true) };
      spawned.push(fake);
      return fake;
    },
    cdpUrlFor: async () => 'ws://cdp',
    exists: async () => ({ data: true }),
    setStatus: ({ state }) => statuses.push(state),
    backoff: 5,
    maxBackoff: 10,
    maxRestarts: 3,
    ...overrides
  });
  return { registry, spawned, statuses };
};

const monitoredBrowser = { workspaceId: 1, browserInstanceId: 2, internalBrowserId: 'br-1' };

test('start is idempotent and spawns one worker per browser', async () => {
  const { registry, spawned } = setup();
  assert.deepEqual(await registry.startBrowserMonitor(monitoredBrowser), { data: true });
  assert.deepEqual(await registry.startBrowserMonitor(monitoredBrowser), { data: true });
  assert.equal(spawned.length, 1);
  assert.equal(registry.monitoredCount(), 1);
});

test('start rejects a bad id and an unresolvable CDP URL, releasing the slot', async () => {
  const { registry, spawned } = setup({ cdpUrlFor: async () => null });
  assert.deepEqual(await registry.startBrowserMonitor({ ...monitoredBrowser, internalBrowserId: '' }), {
    error: 'INVALID_BROWSER_ID'
  });
  assert.deepEqual(await registry.startBrowserMonitor(monitoredBrowser), { error: 'CDP_URL_UNAVAILABLE' });
  assert.equal(registry.isMonitored('br-1'), false);
  assert.equal(spawned.length, 0);
});

test('start releases the slot when the CDP URL lookup throws', async () => {
  const { registry } = setup({
    cdpUrlFor: async () => {
      throw new Error('boom');
    }
  });
  assert.deepEqual(await registry.startBrowserMonitor(monitoredBrowser), { error: 'CDP_URL_UNAVAILABLE' });
  assert.equal(registry.isMonitored('br-1'), false);
});

test('a stop during the CDP URL lookup does not spawn a worker', async () => {
  let release;
  const { registry, spawned } = setup({ cdpUrlFor: () => new Promise((resolve) => (release = resolve)) });
  const starting = registry.startBrowserMonitor(monitoredBrowser);
  await registry.stopBrowserMonitor({ internalBrowserId: 'br-1' });
  release('ws://cdp');
  assert.deepEqual(await starting, { data: false });
  assert.equal(spawned.length, 0);
});

test('status messages are written, but not after the monitor is stopped', async () => {
  const { registry, spawned, statuses } = setup();
  await registry.startBrowserMonitor(monitoredBrowser);
  spawned[0].onStatus({ state: 'ready' });
  assert.deepEqual(statuses, ['ready']);
  await registry.stopBrowserMonitor({ internalBrowserId: 'br-1' });
  assert.equal(spawned[0].stopped, true);
  spawned[0].onStatus({ state: 'disconnected' });
  assert.deepEqual(statuses, ['ready']);
});

test('a crashed worker is restarted while the browser still exists', async () => {
  const { registry, spawned } = setup();
  await registry.startBrowserMonitor(monitoredBrowser);
  spawned[0].onExit();
  assert.ok(await waitFor(() => spawned.length === 2));
  assert.equal(registry.isMonitored('br-1'), true);
});

test('a failed existence check keeps the worker restarting', async () => {
  const { registry, spawned } = setup({ exists: async () => ({ error: 'NETWORK' }) });
  await registry.startBrowserMonitor(monitoredBrowser);
  spawned[0].onExit();
  assert.ok(await waitFor(() => spawned.length === 2));
  assert.equal(registry.isMonitored('br-1'), true);
});

test('a worker exit is final once its VM is confirmed gone', async () => {
  const { registry, spawned, statuses } = setup({ exists: async () => ({ data: false }) });
  await registry.startBrowserMonitor(monitoredBrowser);
  spawned[0].onExit();
  assert.ok(await waitFor(() => !registry.isMonitored('br-1')));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(spawned.length, 1);
  assert.deepEqual(statuses, ['gone']);
});

test('start marks a browser gone when it has no CDP URL and its VM is confirmed gone', async () => {
  const { registry, spawned, statuses } = setup({ cdpUrlFor: async () => null, exists: async () => ({ data: false }) });
  assert.deepEqual(await registry.startBrowserMonitor(monitoredBrowser), { error: 'CDP_URL_UNAVAILABLE' });
  assert.equal(registry.isMonitored('br-1'), false);
  assert.equal(spawned.length, 0);
  assert.deepEqual(statuses, ['gone']);
});

test('start leaves the status alone when it has no CDP URL but the browser may still exist', async () => {
  for (const exists of [async () => ({ data: true }), async () => ({ error: 'NETWORK' })]) {
    const { registry, statuses } = setup({ cdpUrlFor: async () => null, exists });
    assert.deepEqual(await registry.startBrowserMonitor(monitoredBrowser), { error: 'CDP_URL_UNAVAILABLE' });
    assert.deepEqual(statuses, []);
  }
});

test('the monitor gives up after the restart limit', async () => {
  const { registry, spawned } = setup();
  await registry.startBrowserMonitor(monitoredBrowser);
  // Each crash restarts until the 4th exceeds maxRestarts (3).
  for (let crash = 1; crash <= 3; crash += 1) {
    spawned.at(-1).onExit();
    assert.ok(await waitFor(() => spawned.length === crash + 1));
  }
  spawned.at(-1).onExit();
  assert.ok(await waitFor(() => !registry.isMonitored('br-1')));
  assert.equal(spawned.length, 4);
});

test('a ready worker resets the restart count', async () => {
  const { registry, spawned } = setup();
  await registry.startBrowserMonitor(monitoredBrowser);
  for (let crash = 1; crash <= 6; crash += 1) {
    spawned.at(-1).onStatus({ state: 'ready' });
    spawned.at(-1).onExit();
    assert.ok(await waitFor(() => spawned.length === crash + 1));
  }
  assert.equal(registry.isMonitored('br-1'), true);
});

test('a stop cancels a pending restart', async () => {
  const { registry, spawned } = setup({ backoff: 30, maxBackoff: 30 });
  await registry.startBrowserMonitor(monitoredBrowser);
  spawned[0].onExit();
  await new Promise((resolve) => setTimeout(resolve, 5));
  await registry.stopBrowserMonitor({ internalBrowserId: 'br-1' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(spawned.length, 1);
});

test('stopAllBrowserMonitors stops every worker', async () => {
  const { registry, spawned } = setup();
  await registry.startBrowserMonitor(monitoredBrowser);
  await registry.startBrowserMonitor({ ...monitoredBrowser, internalBrowserId: 'br-2' });
  await registry.stopAllBrowserMonitors();
  assert.equal(registry.monitoredCount(), 0);
  assert.ok(spawned.every((fake) => fake.stopped));
});

test('startAllBrowserMonitors starts one worker per provisioned browser and skips unresolvable ones', async () => {
  const { registry, spawned } = setup({
    listBrowsers: async () => ({
      data: [
        { workspaceId: 1, browserInstanceId: 1, internalBrowserId: 'br-1' },
        { workspaceId: 1, browserInstanceId: 2, internalBrowserId: 'br-2' },
        { workspaceId: 2, browserInstanceId: 3, internalBrowserId: 'br-3' }
      ]
    }),
    cdpUrlFor: async ({ browserId }) => (browserId === 'br-2' ? null : 'ws://cdp')
  });
  assert.deepEqual(await registry.startAllBrowserMonitors(), { data: { started: 2, total: 3 } });
  assert.deepEqual(spawned.map((fake) => fake.internalBrowserId).sort(), ['br-1', 'br-3']);
  assert.equal(registry.isMonitored('br-2'), false);
});

test('startAllBrowserMonitors does not double-start a browser that is already monitored', async () => {
  const { registry, spawned } = setup({
    listBrowsers: async () => ({ data: [{ workspaceId: 1, browserInstanceId: 2, internalBrowserId: 'br-1' }] })
  });
  await registry.startBrowserMonitor(monitoredBrowser);
  await registry.startAllBrowserMonitors();
  assert.equal(spawned.length, 1);
});

test('startAllBrowserMonitors reports a failed listing', async () => {
  const { registry } = setup({ listBrowsers: async () => ({ error: 'DB_DOWN' }) });
  assert.deepEqual(await registry.startAllBrowserMonitors(), { error: 'DB_DOWN' });
});

test('nextBrowserStatus never changes a suspended browser, which is unreachable on purpose', () => {
  assert.equal(nextBrowserStatus({ currentStatus: 'suspended', cdpConnected: false }), null);
  assert.equal(nextBrowserStatus({ currentStatus: 'suspended', cdpConnected: true }), null);
});

const stuck = (id, internalBrowserId) => ({
  workspaceId: 1,
  browserInstanceId: id,
  publicId: `B${id}`,
  internalBrowserId
});

test('removeStuckBrowsers stops the VM and monitor, then deletes the row, 8 at a time', async () => {
  const calls = [];
  const result = await removeStuckBrowsers({
    listStuck: async ({ limit }) => {
      calls.push(['list', limit]);
      return { data: [stuck(1, 'vm-1'), stuck(2, '')] };
    },
    stop: async ({ browserId }) => (calls.push(['stop', browserId]), { data: true }),
    stopMonitor: async ({ internalBrowserId }) => calls.push(['monitor', internalBrowserId]),
    remove: async ({ browserInstanceId }) => (calls.push(['delete', browserInstanceId]), { data: true })
  });
  assert.deepEqual(result, { data: 2 });
  assert.equal(STUCK_BROWSERS_PER_RUN, 8);
  assert.deepEqual(calls, [
    ['list', 8],
    ['stop', 'vm-1'],
    ['monitor', 'vm-1'],
    ['delete', 1],
    ['stop', ''],
    ['delete', 2]
  ]);
});

test('removeStuckBrowsers keeps the row when its VM could not be stopped', async () => {
  const deleted = [];
  const result = await removeStuckBrowsers({
    listStuck: async () => ({ data: [stuck(1, 'vm-1'), stuck(2, 'vm-2')] }),
    stop: async ({ browserId }) => (browserId === 'vm-1' ? { error: 'QMP timeout' } : { data: true }),
    stopMonitor: async () => {},
    remove: async ({ browserInstanceId }) => (deleted.push(browserInstanceId), { data: true })
  });
  assert.deepEqual(result, { data: 1 });
  assert.deepEqual(deleted, [2]);
});

test('removeStuckBrowsers reports a failed listing', async () => {
  assert.deepEqual(await removeStuckBrowsers({ listStuck: async () => ({ error: 'db down' }) }), {
    error: 'db down'
  });
});

test('stopDeletedBrowsers stops the VM and then the monitor of each job', async () => {
  const calls = [];
  await stopDeletedBrowsers([{ data: { browserId: 'Qaaa00001' } }, { data: { browserId: 'Qbbb00001' } }], {
    stop: async ({ browserId }) => (calls.push(['stop', browserId]), { data: true }),
    stopMonitor: async ({ internalBrowserId }) => (calls.push(['monitor', internalBrowserId]), { data: true })
  });
  assert.deepEqual(calls, [
    ['stop', 'Qaaa00001'],
    ['monitor', 'Qaaa00001'],
    ['stop', 'Qbbb00001'],
    ['monitor', 'Qbbb00001']
  ]);
});

test('stopDeletedBrowsers fails the job when a VM does not stop, so it is tried again', async () => {
  await assert.rejects(
    stopDeletedBrowsers([{ data: { browserId: 'Qaaa00001' } }], {
      stop: async () => ({ error: 'busy' }),
      stopMonitor: async () => assert.fail('the monitor must stay until the VM stops')
    }),
    /busy/
  );
});

test('stopDeletedBrowsers logs an error when the last try fails', async () => {
  const logged = [];
  const original = consola.error;
  consola.error = (message, attributes) => logged.push(attributes['rb.browser_id']);
  try {
    const fail = { stop: async () => ({ error: 'busy' }), stopMonitor: async () => ({ data: true }) };
    const job = { data: { browserId: 'Qaaa00001' }, retryLimit: 10 };
    await assert.rejects(stopDeletedBrowsers([{ ...job, retryCount: 9 }], fail), /busy/);
    await assert.rejects(stopDeletedBrowsers([{ ...job, retryCount: 10 }], fail), /busy/);
  } finally {
    consola.error = original;
  }
  assert.deepEqual(logged, ['Qaaa00001']);
});

test('stopDeletedBrowsers succeeds when the VM is already gone', async () => {
  const jobs = [{ data: { browserId: 'Qgone0001' } }];
  const stopMonitor = async () => ({ data: false });
  await stopDeletedBrowsers(jobs, { stopMonitor });
  await stopDeletedBrowsers(jobs, { stopMonitor });
});

test('moveBrowserMonitor makes later status writes use the new workspace', async () => {
  const written = [];
  const { registry, spawned } = setup({ setStatus: (status) => written.push(status) });
  await registry.startBrowserMonitor(monitoredBrowser);
  await registry.startBrowserMonitor({ ...monitoredBrowser, browserInstanceId: 3, internalBrowserId: 'br-2' });
  registry.moveBrowserMonitor({ internalBrowserId: 'br-1', workspaceId: 9 });
  registry.moveBrowserMonitor({ internalBrowserId: 'br-unknown', workspaceId: 9 });
  spawned[0].onStatus({ state: 'ready' });
  spawned[1].onStatus({ state: 'ready' });
  assert.deepEqual(written, [
    { workspaceId: 9, browserInstanceId: 2, state: 'ready' },
    { workspaceId: 1, browserInstanceId: 3, state: 'ready' }
  ]);
});
