import test from 'node:test';
import assert from 'node:assert/strict';

const { describe } = test;

process.env.PGLITE_DATA_DIR = 'memory://';

const {
  launchBrowserInstance,
  recordProvisionedBrowser,
  updateBrowserInstanceStatus,
  transitionBrowserInstanceStatus,
  deleteBrowserInstance,
  listBrowserInstancesByWorkspace,
  listProvisionedBrowserInstances,
  terminateBrowserInstance,
  getBrowserInstance,
  getBrowserInstanceByPublicId,
  setBrowserInstanceConfig,
  setBrowserInstanceTags,
  deleteOldBrowserLaunches,
  listStuckStartingBrowserInstances,
  moveBrowserInstances,
  MAX_BROWSER_LAUNCHES_PER_MINUTE
} = await import('./browsers.js');
const { findOrCreateUser } = await import('./users.js');
const { createWorkspace, deleteWorkspace, getCollaborator, ensurePersonalWorkspace } = await import('./workspaces.js');
const { createBrowserHandle } = await import('./browser-handles.js');
const { generateShortId } = await import('../id.js');
const { closeDatabase, getDatabase } = await import('../db/database.js');

test.afterEach(async () => closeDatabase());

// browser_instances FKs to both a workspace and its owning user.
const makeWorkspace = async () => {
  const owner = await findOrCreateUser({ email: 'owner1@example.com' });
  const ownerId = owner.data.id;
  const workspace = await createWorkspace({ name: 'Team', ownerId });
  return { workspaceId: workspace.data.workspaceId, ownerId };
};

test('launchBrowserInstance writes a starting instance and getBrowserInstance reads it back', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();

  const launched = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'calm-otter',
    browserDescription: 'For QA testing'
  });
  assert.equal(launched.error, undefined);
  assert.match(launched.data.publicId, /^B[23456789abcdefghijkmnpqrstuvwxyz]{6}$/);
  assert.equal(
    launched.data.publicId,
    (
      await getBrowserInstanceByPublicId({
        workspaceId,
        publicId: launched.data.publicId
      })
    ).data.publicId
  );

  const fetched = await getBrowserInstance({ workspaceId, browserInstanceId: launched.data.browserInstanceId });
  assert.equal(fetched.data.browserInstanceId, launched.data.browserInstanceId);
  assert.equal(fetched.data.publicId, launched.data.publicId);
  assert.equal(fetched.data.browserName, 'calm-otter');
  assert.equal(fetched.data.status, 'starting');
  assert.equal(fetched.data.internalBrowserId, '');

  assert.deepEqual(await getBrowserInstance({ workspaceId, browserInstanceId: 999999 }), { data: null });
  assert.deepEqual(await getBrowserInstanceByPublicId({ workspaceId, publicId: 'Bzzzzzz' }), { data: null });
});

const browserPublicId = async (workspaceId, browserInstanceId) =>
  (await getBrowserInstance({ workspaceId, browserInstanceId })).data.publicId;

test('launchBrowserInstance assigns a friendly 6-character public id prefixed with B', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  const launched = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'calm-otter',
    browserDescription: ''
  });
  assert.match(
    await browserPublicId(workspaceId, launched.data.browserInstanceId),
    /^B[23456789abcdefghijkmnpqrstuvwxyz]{6}$/
  );
});

test('launchBrowserInstance regenerates the public id when the drawn one is taken', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  const first = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'first',
    browserDescription: ''
  });
  const taken = await browserPublicId(workspaceId, first.data.browserInstanceId);

  let calls = 0;
  const generateId = () => (calls++ === 0 ? taken : generateShortId('B', 6));
  const second = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'second',
    browserDescription: '',
    generateId
  });

  assert.equal(second.error, undefined);
  assert.equal(calls, 2, 'the collision must trigger exactly one redraw');
  assert.notEqual(await browserPublicId(workspaceId, second.data.browserInstanceId), taken);
});

test('recordProvisionedBrowser records the internal id', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  const launched = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'calm-otter',
    browserDescription: ''
  });
  const browserInstanceId = launched.data.browserInstanceId;

  const recorded = await recordProvisionedBrowser({
    workspaceId,
    browserInstanceId,
    internalBrowserId: 'internal-1',
    userId: ownerId
  });
  assert.deepEqual(recorded, { data: true });

  const fetched = await getBrowserInstance({ workspaceId, browserInstanceId });
  assert.equal(fetched.data.internalBrowserId, 'internal-1');
});

test('recordProvisionedBrowser refuses an internal id that is not a safe path segment', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  const launched = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'calm-otter',
    browserDescription: ''
  });
  const browserInstanceId = launched.data.browserInstanceId;

  for (const internalBrowserId of ['x/../../admin', '..', 'a.b', 'a%2f', '']) {
    const result = await recordProvisionedBrowser({
      workspaceId,
      browserInstanceId,
      internalBrowserId,
      userId: ownerId
    });
    assert.deepEqual(result, { error: 'INVALID_BROWSER_ID' }, `for ${JSON.stringify(internalBrowserId)}`);
  }

  // Nothing was written: the instance is still unprovisioned.
  assert.equal((await getBrowserInstance({ workspaceId, browserInstanceId })).data.internalBrowserId, '');
});

test('recordProvisionedBrowser is write-once: a second call cannot re-point an already-provisioned browser', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  const launched = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'calm-otter',
    browserDescription: ''
  });
  const browserInstanceId = launched.data.browserInstanceId;

  const first = await recordProvisionedBrowser({
    workspaceId,
    browserInstanceId,
    internalBrowserId: 'internal-1',
    userId: ownerId
  });
  assert.deepEqual(first, { data: true });

  const second = await recordProvisionedBrowser({
    workspaceId,
    browserInstanceId,
    internalBrowserId: 'internal-2',
    userId: ownerId
  });
  assert.deepEqual(second, { error: 'ALREADY_PROVISIONED' });
  assert.equal((await getBrowserInstance({ workspaceId, browserInstanceId })).data.internalBrowserId, 'internal-1');
});

test('updateBrowserInstanceStatus and deleteBrowserInstance report whether a row existed', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  const launched = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'calm-otter',
    browserDescription: ''
  });
  const browserInstanceId = launched.data.browserInstanceId;

  assert.deepEqual(await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: 'running' }), {
    data: true
  });
  assert.equal((await getBrowserInstance({ workspaceId, browserInstanceId })).data.status, 'running');

  assert.deepEqual(await updateBrowserInstanceStatus({ workspaceId, browserInstanceId: 999999, toStatus: 'running' }), {
    data: false
  });

  assert.deepEqual(await deleteBrowserInstance({ workspaceId, browserInstanceId }), { data: true });
  assert.deepEqual(await getBrowserInstance({ workspaceId, browserInstanceId }), { data: null });
});

test('listBrowserInstancesByWorkspace orders newest first', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  const first = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'first',
    browserDescription: ''
  });
  const second = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'second',
    browserDescription: ''
  });

  const list = await listBrowserInstancesByWorkspace({ workspaceId });
  assert.deepEqual(
    list.data.map((instance) => instance.browserInstanceId),
    [second.data.browserInstanceId, first.data.browserInstanceId]
  );
});

test('listBrowserInstancesByWorkspace and getBrowserInstance repair a missing personal workspace first', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  // Simulate the personal workspace having been deleted out from under the user.
  await deleteWorkspace({ workspaceId });
  const repair = { userId: ownerId, email: 'owner1@example.com' };

  const list = await listBrowserInstancesByWorkspace({ workspaceId, personalWorkspaceRepair: repair });
  assert.deepEqual(list, { data: [] });
  // repairPersonalWorkspace recreates the workspace and seats the owner.
  assert.equal((await getCollaborator({ workspaceId, userId: ownerId })).data.role, 'Owner');
});

test('listProvisionedBrowserInstances returns only browsers that have an internal id', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  const provisioned = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'calm-otter',
    browserDescription: ''
  });
  await launchBrowserInstance({ workspaceId, userId: ownerId, browserName: 'still-starting', browserDescription: '' });
  await recordProvisionedBrowser({
    workspaceId,
    browserInstanceId: provisioned.data.browserInstanceId,
    internalBrowserId: 'br-1',
    userId: ownerId
  });

  const listed = await listProvisionedBrowserInstances();
  assert.deepEqual(listed.data, [
    { workspaceId, browserInstanceId: provisioned.data.browserInstanceId, internalBrowserId: 'br-1' }
  ]);
});

test('listProvisionedBrowserInstances leaves out terminated browsers', async () => {
  const { workspaceId, browserInstanceId } = await makeProvisionedBrowser();
  await terminateBrowserInstance({ workspaceId, browserInstanceId });
  assert.deepEqual((await listProvisionedBrowserInstances()).data, []);
});

test('updateBrowserInstanceStatus never moves a browser out of terminated', async () => {
  const { workspaceId, browserInstanceId, status } = await makeProvisionedBrowser();
  assert.deepEqual(await terminateBrowserInstance({ workspaceId, browserInstanceId }), { data: true });
  assert.deepEqual(await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: 'running' }), {
    data: false
  });
  assert.equal(await status(), 'terminated');
});

const makeProvisionedBrowser = async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  const launched = await launchBrowserInstance({ workspaceId, userId: ownerId, browserName: 'calm-otter' });
  const { browserInstanceId } = launched.data;
  await recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId: 'Qabc12345', userId: ownerId });
  await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: 'running' });
  const status = async () => (await getBrowserInstance({ workspaceId, browserInstanceId })).data.status;
  return { workspaceId, browserInstanceId, status };
};

test('transitionBrowserInstanceStatus changes the status only from the given ones', async () => {
  const { workspaceId, browserInstanceId, status } = await makeProvisionedBrowser();
  const suspend = () =>
    transitionBrowserInstanceStatus({
      workspaceId,
      browserInstanceId,
      fromStatuses: ['running', 'error'],
      toStatus: 'suspended'
    });
  assert.deepEqual(await suspend(), { data: true });
  assert.equal(await status(), 'suspended');
  // A second, racing suspend finds nothing to change.
  assert.deepEqual(await suspend(), { data: false });
  assert.deepEqual(
    await transitionBrowserInstanceStatus({
      workspaceId,
      browserInstanceId,
      fromStatuses: ['suspended'],
      toStatus: 'running'
    }),
    { data: true }
  );
  assert.equal(await status(), 'running');
});

test('updateBrowserInstanceStatus leaves a suspended browser alone', async () => {
  const { workspaceId, browserInstanceId, status } = await makeProvisionedBrowser();
  await transitionBrowserInstanceStatus({
    workspaceId,
    browserInstanceId,
    fromStatuses: ['running'],
    toStatus: 'suspended'
  });
  // A monitor or a failed screenshot reporting the VM unreachable.
  assert.deepEqual(await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: 'error' }), {
    data: false
  });
  assert.equal(await status(), 'suspended');
});

test('listProvisionedBrowserInstances skips suspended browsers, which have nothing to monitor', async () => {
  const { workspaceId, browserInstanceId } = await makeProvisionedBrowser();
  assert.equal((await listProvisionedBrowserInstances()).data.length, 1);
  await transitionBrowserInstanceStatus({
    workspaceId,
    browserInstanceId,
    fromStatuses: ['running'],
    toStatus: 'suspended'
  });
  assert.deepEqual((await listProvisionedBrowserInstances()).data, []);
});

test('a browser starts with the config it was launched with, and setBrowserInstanceConfig replaces it', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  const plain = await launchBrowserInstance({ workspaceId, userId: ownerId, browserName: 'plain' });
  assert.deepEqual(
    (await getBrowserInstance({ workspaceId, browserInstanceId: plain.data.browserInstanceId })).data.config,
    {}
  );

  const launched = await launchBrowserInstance({
    workspaceId,
    userId: ownerId,
    browserName: 'proxied',
    config: { proxy: 'socks5://proxy.example.com:1080' }
  });
  const { browserInstanceId } = launched.data;
  const config = async () => (await getBrowserInstance({ workspaceId, browserInstanceId })).data.config;
  assert.deepEqual(await config(), { proxy: 'socks5://proxy.example.com:1080' });

  assert.deepEqual(await setBrowserInstanceConfig({ workspaceId, browserInstanceId, config: { proxy: null } }), {
    data: true
  });
  assert.deepEqual(await config(), { proxy: null });
});

describe('browsers starting at once', () => {
  // Far ahead of every other test's rows, so only this test's rows are recent.
  let now = 4_000_000_000_000;
  const launch = (workspaceId, userId, at) =>
    launchBrowserInstance({ workspaceId, userId, browserName: 'calm-otter', maxStarting: 2, now: at });

  test('refuses a launch while as many browsers as allowed are starting', async () => {
    now += 10_000_000;
    const { workspaceId, ownerId } = await makeWorkspace();
    const other = await createWorkspace({ name: 'Other', ownerId });
    assert.equal((await launch(workspaceId, ownerId, now)).error, undefined);
    // The limit is for the whole server, not per workspace.
    assert.equal((await launch(other.data.workspaceId, ownerId, now)).error, undefined);
    assert.deepEqual(await launch(workspaceId, ownerId, now), { error: 'TOO_MANY_STARTING', retryAfterSeconds: 15 });
  });

  test('stops counting a browser once it is running', async () => {
    now += 10_000_000;
    const { workspaceId, ownerId } = await makeWorkspace();
    const first = await launch(workspaceId, ownerId, now);
    await launch(workspaceId, ownerId, now);
    await updateBrowserInstanceStatus({
      workspaceId,
      browserInstanceId: first.data.browserInstanceId,
      toStatus: 'running'
    });
    assert.equal((await launch(workspaceId, ownerId, now)).error, undefined);
  });

  test('ignores a browser that has been starting for over 2 minutes', async () => {
    now += 10_000_000;
    const { workspaceId, ownerId } = await makeWorkspace();
    await launch(workspaceId, ownerId, now - 121_000);
    await launch(workspaceId, ownerId, now - 121_000);
    assert.equal((await launch(workspaceId, ownerId, now)).error, undefined);
  });
});

test('listStuckStartingBrowserInstances lists browsers starting for over 2 minutes, oldest first', async () => {
  // Far ahead of every other test's rows, so they all count as stuck; only this workspace's are checked.
  const now = 5_000_000_000_000;
  const { workspaceId, ownerId } = await makeWorkspace();
  const launch = (at) => launchBrowserInstance({ workspaceId, userId: ownerId, browserName: 'calm-otter', now: at });
  const newer = await launch(now - 130_000);
  const older = await launch(now - 200_000);
  await launch(now - 60_000);
  const running = await launch(now - 300_000);
  await updateBrowserInstanceStatus({
    workspaceId,
    browserInstanceId: running.data.browserInstanceId,
    toStatus: 'running'
  });
  const listed = await listStuckStartingBrowserInstances({ now, limit: 100 });
  const ours = listed.data.filter((browser) => browser.workspaceId === workspaceId);
  assert.deepEqual(
    ours.map((browser) => browser.browserInstanceId),
    [older.data.browserInstanceId, newer.data.browserInstanceId]
  );
  assert.equal((await listStuckStartingBrowserInstances({ now, limit: 1 })).data.length, 1);
});

describe('launch rate', () => {
  const NOW = 1_700_000_000_000;
  const launch = (workspaceId, userId, { now = NOW } = {}) =>
    launchBrowserInstance({ workspaceId, userId, browserName: 'calm-otter', launchesPerMinute: 3, now });

  test('refuses a launch over the rate, and says when a slot frees up', async () => {
    const { workspaceId, ownerId } = await makeWorkspace();
    // 50 s, 30 s, and 10 s ago: all in the last minute.
    for (const ago of [50_000, 30_000, 10_000]) {
      assert.equal((await launch(workspaceId, ownerId, { now: NOW - ago })).error, undefined);
    }
    // The oldest leaves the window in 10 s.
    assert.deepEqual(await launch(workspaceId, ownerId), { error: 'LAUNCH_RATE_LIMITED', retryAfterSeconds: 10 });
    assert.equal((await launch(workspaceId, ownerId, { now: NOW + 10_000 })).error, undefined);
  });

  // Otherwise launching and terminating in a loop would get around the rate.
  test('still counts a launch whose browser was terminated', async () => {
    const { workspaceId, ownerId } = await makeWorkspace();
    for (let i = 0; i < 3; i += 1) {
      const launched = await launch(workspaceId, ownerId);
      await deleteBrowserInstance({ workspaceId, browserInstanceId: launched.data.browserInstanceId });
    }
    assert.equal((await launch(workspaceId, ownerId)).error, 'LAUNCH_RATE_LIMITED');
  });

  test('counts each workspace on its own', async () => {
    const { workspaceId, ownerId } = await makeWorkspace();
    const other = await createWorkspace({ name: 'Other', ownerId });
    for (let i = 0; i < 3; i += 1) {
      await launch(workspaceId, ownerId);
    }
    assert.equal((await launch(workspaceId, ownerId)).error, 'LAUNCH_RATE_LIMITED');
    assert.equal((await launch(other.data.workspaceId, ownerId)).error, undefined);
  });

  test('allows 120 launches a minute by default', () => {
    assert.equal(MAX_BROWSER_LAUNCHES_PER_MINUTE, 120);
  });

  test('deleteOldBrowserLaunches removes only launches older than the window', async () => {
    const { workspaceId, ownerId } = await makeWorkspace();
    await launch(workspaceId, ownerId, { now: NOW - 90_000 });
    await launch(workspaceId, ownerId, { now: NOW - 30_000 });
    assert.deepEqual(await deleteOldBrowserLaunches({ now: NOW }), { data: 1 });
    assert.deepEqual(await deleteOldBrowserLaunches({ now: NOW }), { data: 0 });
  });
});

describe('moveBrowserInstances', () => {
  const makePersonal = async (email = 'mover@example.com') => {
    const user = await findOrCreateUser({ email });
    const personal = await ensurePersonalWorkspace({ userId: user.data.id, email, personalWorkspaceId: null });
    return { userId: user.data.id, personalId: personal.data.workspaceId };
  };
  const launchIn = async (workspaceId, userId, { provisioned = true, internalBrowserId = 'Qabc12345' } = {}) => {
    const launched = await launchBrowserInstance({ workspaceId, userId, browserName: 'calm-otter' });
    const { browserInstanceId, publicId } = launched.data;
    if (provisioned) {
      await recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId, userId });
      await updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus: 'running' });
    }
    return { browserInstanceId, publicId };
  };
  const publicIdsIn = async (workspaceId) =>
    (await listBrowserInstancesByWorkspace({ workspaceId })).data.map((b) => b.publicId).sort();

  test('moves the named browsers, keeps their creator and status, and deletes their handles', async () => {
    const { userId, personalId } = await makePersonal();
    const shared = (await createWorkspace({ name: 'Team', ownerId: userId })).data.workspaceId;
    const a = await launchIn(personalId, userId, { internalBrowserId: 'Qaaa11111' });
    const b = await launchIn(personalId, userId);
    await createBrowserHandle({ browserInstanceId: a.browserInstanceId, workspaceId: personalId, userId });
    await createBrowserHandle({ browserInstanceId: b.browserInstanceId, workspaceId: personalId, userId });
    const moved = await moveBrowserInstances({
      fromWorkspaceId: personalId,
      toWorkspaceId: shared,
      publicIds: [a.publicId]
    });
    assert.deepEqual(moved, {
      data: ['Qaaa11111']
    });
    assert.deepEqual(await publicIdsIn(shared), [a.publicId]);
    assert.deepEqual(await publicIdsIn(personalId), [b.publicId]);
    const after = await getBrowserInstance({ workspaceId: shared, browserInstanceId: a.browserInstanceId });
    assert.equal(after.data.creatorUserId, userId);
    assert.equal(after.data.status, 'running');
    const handles = (await (await getDatabase()).query('SELECT browser_instance_id FROM browser_handles')).rows;
    assert.deepEqual(
      handles.map((r) => r.browser_instance_id),
      [b.browserInstanceId]
    );
  });

  test('with all, moves every browser except one still starting', async () => {
    const { userId, personalId } = await makePersonal();
    const shared = (await createWorkspace({ name: 'Team', ownerId: userId })).data.workspaceId;
    const a = await launchIn(personalId, userId);
    const b = await launchIn(personalId, userId);
    const starting = await launchIn(personalId, userId, { provisioned: false });
    const moved = await moveBrowserInstances({ fromWorkspaceId: personalId, toWorkspaceId: shared, all: true });
    assert.equal(moved.data.length, 2);
    assert.deepEqual(await publicIdsIn(shared), [a.publicId, b.publicId].sort());
    assert.deepEqual(await publicIdsIn(personalId), [starting.publicId]);
  });

  test('leaves a starting browser alone even when it is named', async () => {
    const { userId, personalId } = await makePersonal();
    const shared = (await createWorkspace({ name: 'Team', ownerId: userId })).data.workspaceId;
    const starting = await launchIn(personalId, userId, { provisioned: false });
    const moved = await moveBrowserInstances({
      fromWorkspaceId: personalId,
      toWorkspaceId: shared,
      publicIds: [starting.publicId]
    });
    assert.deepEqual(moved, { data: [] });
    assert.deepEqual(await publicIdsIn(personalId), [starting.publicId]);
  });

  test('leaves a terminated browser in Personal, with all and when it is named', async () => {
    const { userId, personalId } = await makePersonal();
    const shared = (await createWorkspace({ name: 'Team', ownerId: userId })).data.workspaceId;
    const ended = await launchIn(personalId, userId);
    await updateBrowserInstanceStatus({
      workspaceId: personalId,
      browserInstanceId: ended.browserInstanceId,
      toStatus: 'terminated'
    });
    const named = await moveBrowserInstances({
      fromWorkspaceId: personalId,
      toWorkspaceId: shared,
      publicIds: [ended.publicId]
    });
    assert.deepEqual(named, { data: [] });
    const all = await moveBrowserInstances({ fromWorkspaceId: personalId, toWorkspaceId: shared, all: true });
    assert.deepEqual(all, { data: [] });
    assert.deepEqual(await publicIdsIn(personalId), [ended.publicId]);
  });

  test('never moves a browser of another workspace, even when its id is named', async () => {
    const { userId, personalId } = await makePersonal();
    const other = await makePersonal('other@example.com');
    const shared = (await createWorkspace({ name: 'Team', ownerId: userId })).data.workspaceId;
    const theirs = await launchIn(other.personalId, other.userId);
    const moved = await moveBrowserInstances({
      fromWorkspaceId: personalId,
      toWorkspaceId: shared,
      publicIds: [theirs.publicId]
    });
    assert.deepEqual(moved, { data: [] });
    assert.deepEqual(await publicIdsIn(other.personalId), [theirs.publicId]);
  });

  test('refuses to move out of a shared workspace', async () => {
    const { userId, personalId } = await makePersonal();
    const shared = (await createWorkspace({ name: 'Team', ownerId: userId })).data.workspaceId;
    const another = (await createWorkspace({ name: 'Other', ownerId: userId })).data.workspaceId;
    const b = await launchIn(shared, userId);
    for (const toWorkspaceId of [another, personalId]) {
      const moved = await moveBrowserInstances({ fromWorkspaceId: shared, toWorkspaceId, all: true });
      assert.deepEqual(moved, { error: 'NOT_PERSONAL_SOURCE' });
    }
    assert.deepEqual(await publicIdsIn(shared), [b.publicId]);
  });

  test('refuses a personal workspace as the target', async () => {
    const { userId, personalId } = await makePersonal();
    const other = await makePersonal('other@example.com');
    const b = await launchIn(personalId, userId);
    const moved = await moveBrowserInstances({
      fromWorkspaceId: personalId,
      toWorkspaceId: other.personalId,
      all: true
    });
    assert.deepEqual(moved, { error: 'NOT_SHARED_TARGET' });
    assert.deepEqual(await publicIdsIn(personalId), [b.publicId]);
  });

  test('moves thousands of browsers in one call', async () => {
    const { userId, personalId } = await makePersonal();
    const shared = (await createWorkspace({ name: 'Team', ownerId: userId })).data.workspaceId;
    await (
      await getDatabase()
    ).query(
      `INSERT INTO browser_instances(workspace_id,browser_name,browser_description,status,user_id,internal_browser_id,public_id,os)
       SELECT $1, 'bulk', '', 'running', $2, '', 'B' || lpad(n::text, 6, '0'), 'debian-13' FROM generate_series(1, 2000) AS n`,
      [personalId, userId]
    );
    const moved = await moveBrowserInstances({ fromWorkspaceId: personalId, toWorkspaceId: shared, all: true });
    assert.equal(moved.data.length, 2000);
    assert.equal((await publicIdsIn(personalId)).length, 0);
  });
});

test('setBrowserInstanceTags changes only the browser in the given workspace', async () => {
  const { workspaceId, ownerId } = await makeWorkspace();
  const other = await createWorkspace({ name: 'Other', ownerId });
  const mine = await launchBrowserInstance({ workspaceId, userId: ownerId, browserName: 'mine', tags: ['keep'] });
  const stored = await setBrowserInstanceTags({
    workspaceId: other.data.workspaceId,
    browserInstanceId: mine.data.browserInstanceId,
    tags: ['hijack']
  });
  assert.equal(stored, false);
  const read = async () =>
    (await getBrowserInstance({ workspaceId, browserInstanceId: mine.data.browserInstanceId })).data;
  assert.deepEqual((await read()).tags, ['keep']);
  const own = await setBrowserInstanceTags({
    workspaceId,
    browserInstanceId: mine.data.browserInstanceId,
    tags: ['new']
  });
  assert.equal(own, true);
  assert.deepEqual((await read()).tags, ['new']);
});
