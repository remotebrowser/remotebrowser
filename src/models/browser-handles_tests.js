import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PGLITE_DATA_DIR = 'memory://';

const {
  DEFAULT_HANDLE_TTL_SECONDS,
  DEFAULT_HANDLE_USAGE_COUNT,
  MAX_LIVE_HANDLES,
  CLEANUP_BATCH_SIZE,
  createBrowserHandle,
  useBrowserHandle,
  cleanupBrowserHandles
} = await import('./browser-handles.js');
const { isWellFormedBrowserHandle, hashBrowserHandle } = await import('../handle.js');
const { findOrCreateUser } = await import('./users.js');
const { ensurePersonalWorkspace } = await import('./workspaces.js');
const { launchBrowserInstance, terminateBrowserInstance } = await import('./browsers.js');
const { getDatabase } = await import('../db/database.js');
const { resetDatabase } = await import('../db/test-database.js');

test.afterEach(async () => resetDatabase());

const makeBrowser = async () => {
  const email = 'owner@example.com';
  const user = await findOrCreateUser({ email });
  const workspace = await ensurePersonalWorkspace({ userId: user.data.id, email, personalWorkspaceId: null });
  const workspaceId = workspace.data.workspaceId;
  const launched = await launchBrowserInstance({ workspaceId, userId: user.data.id, browserName: 'calm-otter' });
  return {
    userId: user.data.id,
    workspaceId,
    browserInstanceId: launched.data.browserInstanceId,
    browserPublicId: launched.data.publicId
  };
};

const rows = async () => (await (await getDatabase()).query('SELECT * FROM browser_handles ORDER BY id')).rows;
const NOW = 1_700_000_000_000;

test('createBrowserHandle refuses a terminated browser', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  await terminateBrowserInstance({ workspaceId, browserInstanceId });
  assert.equal((await createBrowserHandle({ browserInstanceId, workspaceId, userId })).error, 'NO_SUCH_BROWSER');
  assert.deepEqual(await rows(), []);
});

test('the defaults are 2 hours and one use', () => {
  assert.equal(DEFAULT_HANDLE_TTL_SECONDS, 2 * 60 * 60);
  assert.equal(DEFAULT_HANDLE_USAGE_COUNT, 1);
});

test('createBrowserHandle returns the handle once and stores only its digest', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  const created = await createBrowserHandle({ browserInstanceId, workspaceId, userId, now: NOW });
  assert.equal(created.error, undefined);
  const { handle, handleId, expiresTimestamp, usageCount } = created.data;
  assert.ok(isWellFormedBrowserHandle(handle));
  assert.match(handleId, /^h[23456789abcdefghijkmnpqrstuvwxyz]{10}$/);
  assert.equal(expiresTimestamp, NOW + 2 * 60 * 60 * 1000);
  assert.equal(usageCount, 1);
  const [row] = await rows();
  assert.equal(row.handle_hash, hashBrowserHandle(handle));
  assert.equal(row.usage_count, 1);
  assert.equal(Number(row.user_id), userId);
  assert.equal(Number(row.workspace_id), workspaceId);
  assert.ok(!Object.values(row).includes(handle), 'the plain handle must not be stored');
});

test('a browser can have many handles, each with its own settings', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  const a = await createBrowserHandle({ browserInstanceId, workspaceId, userId, now: NOW });
  const b = await createBrowserHandle({
    browserInstanceId,
    workspaceId,
    userId,
    ttlSeconds: 60,
    usageCount: 5,
    now: NOW
  });
  assert.notEqual(a.data.handle, b.data.handle);
  assert.equal((await rows()).length, 2);
  assert.equal(b.data.usageCount, 5);
  assert.equal(b.data.expiresTimestamp, NOW + 60_000);
});

test('createBrowserHandle refuses a missing browser, and a browser at the cap of usable handles', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  assert.equal(
    (await createBrowserHandle({ browserInstanceId: 999999, workspaceId, userId })).error,
    'NO_SUCH_BROWSER'
  );
  for (let i = 0; i < MAX_LIVE_HANDLES; i += 1) {
    assert.equal((await createBrowserHandle({ browserInstanceId, workspaceId, userId, now: NOW })).error, undefined);
  }
  assert.equal(
    (await createBrowserHandle({ browserInstanceId, workspaceId, userId, now: NOW })).error,
    'TOO_MANY_HANDLES'
  );
  // Once they expire, they stop counting.
  const later = NOW + 3 * 60 * 60 * 1000;
  assert.equal((await createBrowserHandle({ browserInstanceId, workspaceId, userId, now: later })).error, undefined);
});

test('useBrowserHandle takes a use and says whose permission to check', async () => {
  const { userId, workspaceId, browserInstanceId, browserPublicId } = await makeBrowser();
  const { handle, handleId } = (
    await createBrowserHandle({ browserInstanceId, workspaceId, userId, usageCount: 3, now: NOW })
  ).data;
  const used = await useBrowserHandle({ handle, now: NOW + 1000 });
  assert.deepEqual(used.data, { handleId, workspaceId, userId, browserPublicId, usesLeft: 2 });
  assert.equal((await rows())[0].usage_count, 2);
});

test('with the default of one use, the first attempt works and the second is rejected and deletes the handle', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  const { handle } = (await createBrowserHandle({ browserInstanceId, workspaceId, userId, now: NOW })).data;
  const first = await useBrowserHandle({ handle, now: NOW + 1000 });
  assert.equal(first.data.usesLeft, 0);
  assert.equal((await rows()).length, 1);
  assert.deepEqual(await useBrowserHandle({ handle, now: NOW + 2000 }), { data: null });
  assert.equal((await rows()).length, 0);
  assert.deepEqual(await useBrowserHandle({ handle, now: NOW + 3000 }), { data: null });
});

test('every attempt takes a use until none is left', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  const { handle } = (await createBrowserHandle({ browserInstanceId, workspaceId, userId, usageCount: 3, now: NOW }))
    .data;
  const left = [];
  for (let i = 0; i < 3; i += 1) left.push((await useBrowserHandle({ handle, now: NOW + 1 })).data.usesLeft);
  assert.deepEqual(left, [2, 1, 0]);
  assert.equal((await useBrowserHandle({ handle, now: NOW + 1 })).data, null);
  assert.equal((await rows()).length, 0);
});

test('two attempts at the same time cannot share the last use', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  const { handle } = (await createBrowserHandle({ browserInstanceId, workspaceId, userId, now: NOW })).data;
  const results = await Promise.all([
    useBrowserHandle({ handle, now: NOW + 1 }),
    useBrowserHandle({ handle, now: NOW + 1 })
  ]);
  assert.equal(results.filter((r) => r.data).length, 1);
});

test('an expired handle is rejected and deleted, even with uses left', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  const { handle, expiresTimestamp } = (
    await createBrowserHandle({ browserInstanceId, workspaceId, userId, usageCount: 5, now: NOW })
  ).data;
  assert.equal((await useBrowserHandle({ handle, now: expiresTimestamp })).data, null);
  assert.equal((await rows()).length, 0);
});

test('an unknown handle gets no data and nothing changes', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  await createBrowserHandle({ browserInstanceId, workspaceId, userId, now: NOW });
  assert.deepEqual(await useBrowserHandle({ handle: `H${'a'.repeat(32)}`, now: NOW + 1 }), { data: null });
  assert.equal((await rows())[0].usage_count, 1);
});

test('terminating the browser removes its handles', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  await createBrowserHandle({ browserInstanceId, workspaceId, userId });
  await (await getDatabase()).query('DELETE FROM browser_instances WHERE id=$1', [browserInstanceId]);
  assert.equal((await rows()).length, 0);
});

test('cleanupBrowserHandles deletes expired and spent handles only', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  const make = (options) => createBrowserHandle({ browserInstanceId, workspaceId, userId, now: NOW, ...options });
  const live = await make({ usageCount: 2 });
  await make({ ttlSeconds: 1 });
  const spent = await make();
  await useBrowserHandle({ handle: spent.data.handle, now: NOW + 1 });
  const removed = await cleanupBrowserHandles({ now: NOW + 5000 });
  assert.equal(removed.data, 2);
  const left = await rows();
  assert.equal(left.length, 1);
  assert.equal(left[0].public_id, live.data.handleId);
});

test('cleanupBrowserHandles removes at most 32 handles per run, and the next run takes the rest', async () => {
  assert.equal(CLEANUP_BATCH_SIZE, 32);
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  const database = await getDatabase();
  await database.query(
    `INSERT INTO browser_handles(public_id,handle_hash,browser_instance_id,workspace_id,user_id,usage_count,created_timestamp,expires_timestamp)
     SELECT 'h' || n, 'hash' || n, $1, $2, $3, 1, $4, $5 FROM generate_series(1, 40) AS n`,
    [browserInstanceId, workspaceId, userId, NOW, NOW + 1000]
  );
  assert.equal((await cleanupBrowserHandles({ now: NOW + 2000 })).data, 32);
  assert.equal((await rows()).length, 8);
  assert.equal((await cleanupBrowserHandles({ now: NOW + 2000 })).data, 8);
});

test('createBrowserHandle refuses a browser that is not in the given workspace', async () => {
  const { userId, browserInstanceId } = await makeBrowser();
  const other = await findOrCreateUser({ email: 'other@example.com' });
  const otherWorkspace = await ensurePersonalWorkspace({
    userId: other.data.id,
    email: 'other@example.com',
    personalWorkspaceId: null
  });
  const created = await createBrowserHandle({
    browserInstanceId,
    workspaceId: otherWorkspace.data.workspaceId,
    userId
  });
  assert.equal(created.error, 'NO_SUCH_BROWSER');
  assert.deepEqual(await rows(), []);
});

test('useBrowserHandle refuses a handle whose browser has left its workspace', async () => {
  const { userId, workspaceId, browserInstanceId } = await makeBrowser();
  const created = await createBrowserHandle({ browserInstanceId, workspaceId, userId, now: NOW });
  const database = await getDatabase();
  const other = await database.query(
    "INSERT INTO workspaces(name,owner_id,personal,public_id) VALUES('Team',$1,false,'Wteam22') RETURNING id",
    [userId]
  );
  await database.query('UPDATE browser_instances SET workspace_id=$1 WHERE id=$2', [
    other.rows[0].id,
    browserInstanceId
  ]);
  assert.deepEqual(await useBrowserHandle({ handle: created.data.handle, now: NOW }), { data: null });
});
