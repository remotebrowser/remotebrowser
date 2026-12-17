import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { createBatch, getBatch, runBatchJob, cleanupBatches, probeTiming } from './batch.js';
import { getDatabase } from './db/database.js';
import { transitionBrowserInstanceStatus, getBrowserInstance, moveBrowserInstances } from './models/browsers.js';
import { browserMonitors } from './browser.js';
import { suspendBrowserInstance } from './routes/browsers/suspend.js';
import { holdBatchGuard, takeSuspendSlot, suspendSlotDue, timing } from './models/batch-guard.js';
import { claimBatchItem, completeBatchItem } from './models/batch.js';
import { startScheduler, drainScheduler } from './scheduler.js';
import { createApiKey } from './models/apikeys.js';
import { findOrCreateUser } from './models/users.js';
import { createCollaborator, createWorkspace, ensurePersonalWorkspace } from './models/workspaces.js';
import { routes } from './routes/api/batch.js';
import { vms, setVmClient } from './vm/index.js';

const originalVms = vms;
timing.suspendGapSeconds = 0;
test.afterEach(async () => {
  await drainScheduler();
  setVmClient(originalVms);
});

const arrange = async () => {
  const database = await getDatabase();
  const boss = await startScheduler();
  for (const queue of ['batch-resume', 'batch-suspend']) await boss.offWork(queue);
  const { data: owner } = await findOrCreateUser({ email: 'owner@example.test' });
  const {
    data: { workspaceId }
  } = await createWorkspace({ name: 'Team', ownerId: owner.id });
  const workspace = { id: workspaceId, role: 'Owner' };
  const user = owner;
  const browser = async (publicId, status = 'running', creator = owner.id) => {
    await database.query(
      `INSERT INTO browser_instances (public_id, status, workspace_id, user_id, browser_name, internal_browser_id, os)
       VALUES ($1, $2, $3, $4, $1, 'Qabc12345', 'debian-13')`,
      [publicId, status, workspaceId, creator]
    );
    return publicId;
  };
  const enqueue = (browser_ids, action = 'suspend', scheduler = boss) =>
    createBatch({ action, browser_ids }, { workspace, user }, scheduler);
  const read = async (batch) => (await getBatch({ batchId: batch.data.batch_id, workspaceId })).data;
  const take = (queue = 'batch-suspend', batchSize = 1) =>
    boss.fetch(queue, { includeMetadata: true, batchSize, ignoreStartAfter: true });
  const setStatus = (id, status) =>
    database.query('UPDATE browser_instances SET status = $2 WHERE public_id = $1', [id, status]);
  const remove = (id) => database.query('DELETE FROM browser_instances WHERE public_id = $1', [id]);
  const jobs = (queue) => boss.findJobs(queue);
  return { database, boss, workspaceId, workspace, user, browser, enqueue, read, take, setStatus, remove, jobs };
};

test('the API freezes the ids and reports workspace permissions and state', async () => {
  const { jobs, browser, workspaceId, user } = await arrange();
  const { data: member } = await findOrCreateUser({ email: 'member@example.test' });
  for (const [userId, email, role] of [
    [member.id, 'member@example.test', 'User'],
    [user.id, 'owner@example.test', 'Admin']
  ]) {
    assert.ok((await createCollaborator({ workspaceId, userId, email, role, workspaceName: 'Team' })).data);
  }
  const key = async (id, workspace = workspaceId) =>
    (await createApiKey({ workspaceId: workspace, userId: id, name: 'Test', expiration: '1d' })).data.apiKey;
  const memberKey = await key(member.id);
  const ownerKey = await key(user.id);
  const {
    data: { workspaceId: otherWorkspace }
  } = await createWorkspace({ name: 'Other', ownerId: user.id });
  await createCollaborator({
    workspaceId: otherWorkspace,
    userId: user.id,
    email: 'owner@example.test',
    role: 'Owner',
    workspaceName: 'Other'
  });
  const otherKey = await key(user.id, otherWorkspace);
  const app = new Hono().route('/api/v1/browsers/batch', routes);
  const request = (apiKey, options, id = '') =>
    app.request('/api/v1/browsers/batch' + id, {
      headers: { 'authorization': 'Bearer ' + apiKey, 'content-type': 'application/json' },
      ...(options && { method: 'POST', body: JSON.stringify(options) })
    });
  await browser('Bmine', 'running', member.id);
  await browser('Btheirs');
  await browser('Bsuspended', 'suspended', member.id);

  assert.equal((await app.request('/api/v1/browsers/batch')).status, 401);

  const posted = await request(memberKey, {
    action: 'suspend',
    browser_ids: ['Bmine', 'Btheirs', 'Bsuspended', 'Bmissing', 'Bmine']
  });
  assert.equal(posted.status, 202);
  const { batch_id, ...counts } = await posted.json();
  assert.deepEqual(counts, {
    action: 'suspend',
    total: 4,
    queued: 1,
    skipped: 3,
    rate_per_minute: 3,
    estimated_minutes: 1
  });
  await browser('Bnew', 'running', member.id);
  const progress = await (await request(memberKey, null, '/' + batch_id)).json();
  assert.equal(progress.finished, false);
  assert.deepEqual(progress.counts, { queued: 1, running: 0, done: 0, skipped: 3, failed: 0 });
  assert.deepEqual(progress.browsers, [
    { browser_id: 'Bmine', status: 'queued', reason: null },
    { browser_id: 'Bmissing', status: 'skipped', reason: 'not_found' },
    { browser_id: 'Bsuspended', status: 'skipped', reason: 'wrong_state' },
    { browser_id: 'Btheirs', status: 'skipped', reason: 'not_allowed' }
  ]);
  assert.equal((await request(otherKey, null, '/' + batch_id)).status, 404);
  assert.equal((await jobs('batch-suspend')).length, 1);

  const allowed = await request(ownerKey, { action: 'suspend', browser_ids: ['Bmine', 'Btheirs'] });
  assert.equal((await allowed.json()).queued, 1);
});

test('a stale guard row does not admit a third live call while two callbacks still run', async () => {
  const { database } = await arrange();
  const gate = Promise.withResolvers();
  const first = holdBatchGuard({ browserId: 'Blive1', action: 'suspend' }, () => gate.promise);
  const second = holdBatchGuard({ browserId: 'Blive2', action: 'suspend' }, () => gate.promise);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await database.query("UPDATE batch_guards SET beat = now() - interval '61 seconds'");
  let third = 0;
  assert.equal(await holdBatchGuard({ browserId: 'Blive3', action: 'suspend' }, async () => void third++), false);
  assert.equal(await holdBatchGuard({ browserId: 'Blive1' }, async () => void third++), false);
  assert.equal(third, 0);
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(await holdBatchGuard({ browserId: 'Blive3', action: 'suspend' }, async () => void third++), true);
  assert.equal(third, 1);
});

test('deletion inside the VM call keeps a skipped result with the browser ID', async () => {
  const { browser, enqueue, read, take, remove } = await arrange();
  const batch = await enqueue([await browser('Bdeleted')]);
  const jobs = await take();
  const suspend = async () => {
    await remove('Bdeleted');
    throw new Error('VM was removed');
  };
  await runBatchJob(jobs, { suspend });
  await runBatchJob(jobs, { suspend: () => assert.fail('The VM must stay untouched') });
  const progress = await read(batch);
  assert.ok(progress);
  assert.deepEqual(progress.browsers, [{ browser_id: 'Bdeleted', status: 'skipped', reason: 'browser_deleted' }]);
});

test('a queued item cannot run more than seven hours after submission', async () => {
  const { database, browser, enqueue, read, take } = await arrange();
  const batch = await enqueue([await browser('Bexpired')]);
  const nearDeadline = await enqueue([await browser('Bnear')]);
  await database.query("UPDATE batches SET created_timestamp = now() - interval '419 minutes' WHERE public_id = $1", [
    nearDeadline.data.batch_id
  ]);
  await database.query("UPDATE batches SET created_timestamp = now() - interval '421 minutes' WHERE public_id = $1", [
    batch.data.batch_id
  ]);
  setVmClient({ resolveCdpUrl: async () => 'ws://local.test' });
  let calls = 0;
  const suspend = async ({ workspaceId, browser, mark }) => {
    assert.equal(browser.publicId, 'Bnear');
    calls++;
    return mark({
      workspaceId,
      browserInstanceId: browser.browserInstanceId,
      fromStatuses: ['running'],
      toStatus: 'suspended'
    });
  };
  for (const job of await take('batch-suspend', 2)) {
    assert.equal(new Date(job.keepUntil) - new Date(job.createdOn), 7 * 60 * 60 * 1000);
    assert.equal(job.expireInSeconds, 8 * 60 * 60);
    await runBatchJob([job], { suspend });
  }
  assert.equal(calls, 1);
  assert.equal((await read(batch)).browsers[0].reason, 'timeout');
  assert.equal((await read(batch)).counts.skipped, 1);
  assert.equal((await read(nearDeadline)).counts.done, 1);
});

test('a request needs a list of 1 to 1,000 browser IDs', async () => {
  const { jobs, workspaceId, user, browser } = await arrange();
  await createCollaborator({
    workspaceId,
    userId: user.id,
    email: 'owner@example.test',
    role: 'Admin',
    workspaceName: 'Team'
  });
  const key = (await createApiKey({ workspaceId, userId: user.id, name: 'Test', expiration: '1d' })).data.apiKey;
  const app = new Hono().route('/api/v1/browsers/batch', routes);
  const post = (body) =>
    app.request('/api/v1/browsers/batch', {
      method: 'POST',
      headers: { 'authorization': 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
  await browser('Bone');
  for (const body of [
    { action: 'suspend' },
    { action: 'suspend', browser_ids: [] },
    { action: 'suspend', browser_ids: 'Bone' },
    { action: 'suspend', browser_ids: [7] },
    { action: 'delete', browser_ids: ['Bone'] },
    { action: 'suspend', filter: 'status:running' }
  ]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
  const tooMany = await post({ action: 'suspend', browser_ids: Array(1001).fill('Bone') });
  assert.equal(tooMany.status, 400);
  assert.match((await tooMany.json()).error, /1001/);
  assert.equal((await jobs('batch-suspend')).length, 0);
  const most = await post({ action: 'suspend', browser_ids: Array(1000).fill('Bone') });
  assert.equal(most.status, 202);
  assert.deepEqual(await most.json().then(({ total, queued }) => [total, queued]), [1, 1]);
});

test('all batch suspends share one pace of three a minute', async () => {
  const { database } = await arrange();
  timing.suspendGapSeconds = 1000;
  try {
    assert.equal(await suspendSlotDue(database), true);
    assert.equal(await takeSuspendSlot(database), true);
    assert.equal(await takeSuspendSlot(database), false);
    assert.equal(await suspendSlotDue(database), false);
  } finally {
    timing.suspendGapSeconds = 0;
  }
});

test('a suspend owns the pace slot before it claims the browser, and the slot is stamped after the lock', async () => {
  const { database, browser, enqueue, take, read } = await arrange();
  timing.suspendGapSeconds = 1000;
  await database.query("DELETE FROM batch_guards WHERE key = 'pace:suspend'");
  const batch = await enqueue([await browser('Bslot')]);
  let slotFree;
  const suspend = async ({ workspaceId, browser, mark }) => {
    slotFree = await takeSuspendSlot(database);
    return mark({
      workspaceId,
      browserInstanceId: browser.browserInstanceId,
      fromStatuses: ['running'],
      toStatus: 'suspended'
    });
  };
  try {
    await runBatchJob(await take(), { suspend });
    assert.equal(slotFree, false);
    assert.equal((await read(batch)).counts.done, 1);
    await database.query("DELETE FROM batch_guards WHERE key = 'pace:suspend'");
    await database.transaction(async (tx) => {
      await new Promise((resolve) => setTimeout(resolve, 600));
      assert.equal(await takeSuspendSlot(tx), true);
    });
    const { rows } = await database.query(
      "SELECT clock_timestamp() - beat < interval '300 milliseconds' AS fresh FROM batch_guards WHERE key = 'pace:suspend'"
    );
    assert.equal(rows[0].fresh, true);
  } finally {
    timing.suspendGapSeconds = 0;
  }
});

test('an item whose browser moved or whose time ran out while it waited for the slot is skipped', async () => {
  const { database, browser, enqueue, read, take, user } = await arrange();
  const {
    data: { workspaceId: other }
  } = await createWorkspace({ name: 'Other', ownerId: user.id });
  const calls = [];
  const suspend = async ({ browser }) => {
    calls.push(browser.publicId);
    return {};
  };
  const waitFor = async (publicId, change) => {
    const batch = await enqueue([await browser(publicId)]);
    await database.query("DELETE FROM batch_guards WHERE key = 'pace:suspend'");
    await takeSuspendSlot(database);
    const running = runBatchJob(await take(), { suspend });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await change();
    await running;
    return (await read(batch)).browsers[0].reason;
  };
  timing.suspendGapSeconds = 1;
  try {
    const moved = await waitFor('Bmoved', () =>
      database.query("UPDATE browser_instances SET workspace_id = $1 WHERE public_id = 'Bmoved'", [other])
    );
    const late = await waitFor('Blate', () =>
      database.query("UPDATE batches SET created_timestamp = now() - interval '8 hours'")
    );
    assert.deepEqual([moved, late], ['moved', 'timeout']);
  } finally {
    timing.suspendGapSeconds = 0;
  }
  assert.deepEqual(calls, []);
});
