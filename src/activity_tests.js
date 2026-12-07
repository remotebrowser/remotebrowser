import test from 'node:test';
import assert from 'node:assert/strict';
import { consola } from 'consola/basic';

process.env.PGLITE_DATA_DIR = 'memory://';

const { openClientConnection, touchBrowser } = await import('./activity.js');
const { findOrCreateUser } = await import('./models/users.js');
const { ensurePersonalWorkspace } = await import('./models/workspaces.js');
const { launchBrowserInstance, recordProvisionedBrowser, getBrowserInstanceByPublicId } =
  await import('./models/browsers.js');
const { closeDatabase, getDatabase } = await import('./db/database.js');

test.afterEach(async () => {
  await closeDatabase();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

const makeBrowsers = async (...internalBrowserIds) => {
  const email = 'user@example.com';
  const user = await findOrCreateUser({ email });
  const workspace = await ensurePersonalWorkspace({ userId: user.data.id, email, personalWorkspaceId: null });
  const { workspaceId } = workspace.data;
  const browsers = [];
  for (const internalBrowserId of internalBrowserIds) {
    const launched = await launchBrowserInstance({ workspaceId, userId: user.data.id, browserName: 'calm-otter' });
    const { browserInstanceId, publicId } = launched.data;
    await recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId, userId: user.data.id });
    browsers.push({
      id: browserInstanceId,
      read: async () => (await getBrowserInstanceByPublicId({ workspaceId, publicId })).data.lastActiveAt
    });
  }
  return browsers;
};

test('a new browser has no last activity time', async () => {
  const [{ id, read }] = await makeBrowsers('Qabc12345');
  assert.equal(await read(), null);
});

test('a connection saves the time at once', async () => {
  const [{ id, read }] = await makeBrowsers('Qabc12345');
  openClientConnection(id, 1000);
  await settle();
  assert.equal(await read(), 1000);
});

test('a connection saves a message at most once every 60 seconds', async () => {
  const [{ id, read }] = await makeBrowsers('Qabc12345');
  const connection = openClientConnection(id, 1000);
  await settle();
  connection.message(60_999);
  await settle();
  assert.equal(await read(), 1000);
  connection.message(61_000);
  await settle();
  assert.equal(await read(), 61_000);
});

test('each connection has its own throttle', async () => {
  const [first, second] = await makeBrowsers('Qabc12345', 'Qdef67890');
  const a = openClientConnection(first.id, 1000);
  const b = openClientConnection(second.id, 50_000);
  await settle();
  a.message(61_000);
  b.message(61_000);
  await settle();
  assert.equal(await first.read(), 61_000);
  assert.equal(await second.read(), 50_000);
});

test('a close that the client starts saves the time, and a close that the browser starts does not', async () => {
  const [{ id, read }] = await makeBrowsers('Qabc12345');
  openClientConnection(id, 1000).close({ startedByClient: false, at: 9000 });
  await settle();
  assert.equal(await read(), 1000);
  openClientConnection(id, 2000).close({ startedByClient: true, at: 9500 });
  await settle();
  assert.equal(await read(), 9500);
});

test('a late write does not move the time back', async () => {
  const [{ id, read }] = await makeBrowsers('Qabc12345');
  await touchBrowser(id, 2000);
  openClientConnection(id, 1000);
  await settle();
  assert.equal(await read(), 2000);
});

test('after a failed write, a message 5 seconds later tries again', async (t) => {
  const [{ id, read }] = await makeBrowsers('Qabc12345');
  t.mock.method(consola, 'warn', () => {});
  const database = await getDatabase();
  const failing = t.mock.method(database, 'query', async () => {
    throw new Error('disk full');
  });
  const connection = openClientConnection(id, 1000);
  await settle();
  failing.mock.restore();
  connection.message(6000);
  await settle();
  assert.equal(await read(), 6000);
});

test('many messages while the database fails give at most one write every 5 seconds', async (t) => {
  const [{ id }] = await makeBrowsers('Qabc12345');
  t.mock.method(consola, 'warn', () => {});
  const writes = t.mock.method(await getDatabase(), 'query', async () => {
    throw new Error('disk full');
  });
  const connection = openClientConnection(id, 1000);
  for (let at = 1000; at <= 16_000; at += 10) {
    connection.message(at);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(writes.mock.callCount(), 4);
});

test('after a write that changes no row, a message 5 seconds later writes', async () => {
  const connection = openClientConnection(1, 1000);
  await settle();
  const [{ id, read }] = await makeBrowsers('Qabc12345');
  assert.equal(id, 1);
  connection.message(5999);
  await settle();
  assert.equal(await read(), null);
  connection.message(6000);
  await settle();
  assert.equal(await read(), 6000);
});

test('activity changes only the resolved row, also when two rows have the same internal id', async () => {
  const [first, second] = await makeBrowsers('Qabc12345', 'Qabc12345');
  await touchBrowser(second.id, 1000);
  assert.equal(await first.read(), null);
  assert.equal(await second.read(), 1000);
});

test('touchBrowser saves only when the saved time is older than 60 seconds', async () => {
  const [{ id, read }] = await makeBrowsers('Qabc12345');
  await touchBrowser(id, 1000);
  assert.equal(await read(), 1000);
  await touchBrowser(id, 60_999);
  assert.equal(await read(), 1000);
  await touchBrowser(id, 61_001);
  assert.equal(await read(), 61_001);
});

test('each failed save is logged and does not throw', async (t) => {
  const [{ id }] = await makeBrowsers('Qabc12345');
  const warn = t.mock.method(consola, 'warn', () => {});
  t.mock.method(await getDatabase(), 'query', async () => {
    throw new Error('disk full');
  });
  openClientConnection(id, 1000);
  await touchBrowser(id, 2000);
  await settle();
  assert.equal(warn.mock.callCount(), 2);
});
