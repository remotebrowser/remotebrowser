import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PGLITE_DATA_DIR = 'memory://';

const { authorizeHandleBrowser } = await import('./cdp.js');
const { findOrCreateUser } = await import('./models/users.js');
const { ensurePersonalWorkspace, createWorkspace, createCollaborator, deleteCollaborator } =
  await import('./models/workspaces.js');
const { launchBrowserInstance, recordProvisionedBrowser } = await import('./models/browsers.js');
const { createBrowserHandle } = await import('./models/browser-handles.js');
const { getDatabase, closeDatabase } = await import('./db/database.js');

test.afterEach(async () => closeDatabase());

const makeUser = async (email) => {
  const user = await findOrCreateUser({ email });
  const workspace = await ensurePersonalWorkspace({ userId: user.data.id, email, personalWorkspaceId: null });
  return { userId: user.data.id, personalWorkspaceId: workspace.data.workspaceId };
};

const makeBrowser = async ({ workspaceId, userId }) => {
  const launched = await launchBrowserInstance({ workspaceId, userId, browserName: 'calm-otter' });
  const { browserInstanceId, publicId } = launched.data;
  await recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId: 'Qabc12345', userId });
  return publicId;
};

test('authorizeHandleBrowser reaches the browser for the owner of a personal workspace', async () => {
  const { userId, personalWorkspaceId } = await makeUser('owner@example.com');
  const browserPublicId = await makeBrowser({ workspaceId: personalWorkspaceId, userId });
  const result = await authorizeHandleBrowser({ userId, workspaceId: personalWorkspaceId, browserPublicId });
  const [{ id }] = (await (await getDatabase()).query('SELECT id FROM browser_instances')).rows;
  assert.deepEqual(result, { data: 'Qabc12345', browserInstanceId: id });
});

test('authorizeHandleBrowser refuses once the creator left a shared workspace', async () => {
  const owner = await makeUser('owner@example.com');
  const member = await makeUser('member@example.com');
  const workspace = await createWorkspace({ name: 'Team', ownerId: owner.userId });
  const workspaceId = workspace.data.workspaceId;
  await createCollaborator({
    workspaceId,
    userId: member.userId,
    email: 'member@example.com',
    role: 'User',
    workspaceName: 'Team'
  });
  const browserPublicId = await makeBrowser({ workspaceId, userId: owner.userId });
  const [{ id: browserInstanceId }] = (await (await getDatabase()).query('SELECT id FROM browser_instances')).rows;
  assert.deepEqual(await authorizeHandleBrowser({ userId: member.userId, workspaceId, browserPublicId }), {
    data: 'Qabc12345',
    browserInstanceId
  });
  await createBrowserHandle({
    browserInstanceId,
    workspaceId,
    userId: member.userId
  });
  await deleteCollaborator({ workspaceId, userId: member.userId });
  // Their handles go with them, so a re-invite does not revive them.
  assert.equal((await (await getDatabase()).query('SELECT 1 FROM browser_handles')).rows.length, 0);
  assert.deepEqual(await authorizeHandleBrowser({ userId: member.userId, workspaceId, browserPublicId }), {
    error: 'UNAUTHORIZED'
  });
});

test('authorizeHandleBrowser refuses a user who does not exist, and finds no browser that is gone', async () => {
  const { userId, personalWorkspaceId } = await makeUser('owner@example.com');
  assert.deepEqual(
    await authorizeHandleBrowser({ userId: 999999, workspaceId: personalWorkspaceId, browserPublicId: 'Bxxxxxx' }),
    { error: 'UNAUTHORIZED' }
  );
  assert.deepEqual(
    await authorizeHandleBrowser({ userId, workspaceId: personalWorkspaceId, browserPublicId: 'Bmissing' }),
    { data: null }
  );
});
