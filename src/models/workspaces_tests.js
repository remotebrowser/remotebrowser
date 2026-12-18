import test from 'node:test';
import assert from 'node:assert/strict';

process.env.PGLITE_DATA_DIR = 'memory://';

const {
  createWorkspace,
  PERSONAL_WORKSPACE_NAME,
  ensurePersonalWorkspace,
  repairPersonalWorkspace,
  deleteWorkspace,
  getCollaborator,
  createCollaborator,
  updateCollaboratorRole,
  deleteCollaborator,
  listCollaboratorsByUser,
  listCollaboratorsByWorkspace,
  createInvitation,
  deleteInvitation,
  listInvitationsByEmail,
  listInvitationsByWorkspace,
  claimInvitationsForUser,
  getInvitation,
  replaceInvitationLink,
  findInvitationByLinkToken,
  expireInvitationLinksForTests,
  transferOwnership,
  renameWorkspace,
  deleteWorkspaceCascade
} = await import('./workspaces.js');
const { findOrCreateUser, recordSigninCode, signinCodeExists } = await import('./users.js');
const { generateShortId } = await import('../id.js');
const { createApiKey } = await import('./apikeys.js');
const { authenticateApiKey } = await import('../middleware/apikey.js');
const { getDatabase } = await import('../db/database.js');
const { failOn, withoutTable } = await import('../db/test-database.js');
const { startScheduler, drainScheduler, STOP_BROWSERS_QUEUE } = await import('../scheduler.js');

// Workspaces, collaborators and invitations all FK back to users, so every
// test needs its owners created first.
const makeUser = async (email) => (await findOrCreateUser({ email })).data.id;

const workspacePublicId = async (workspaceId) =>
  (await (await getDatabase()).query('SELECT public_id FROM workspaces WHERE id=$1', [workspaceId])).rows[0].public_id;

test('createWorkspace generates an id, and repairs at a fixed id idempotently', async () => {
  const ownerId = await makeUser('owner1@example.com');

  const generated = await createWorkspace({ name: 'Team', ownerId });
  assert.equal(generated.error, undefined);
  assert.ok(Number.isSafeInteger(generated.data.workspaceId));

  const first = await createWorkspace({
    name: PERSONAL_WORKSPACE_NAME,
    ownerId,
    personal: true,
    workspaceId: 2345
  });
  assert.deepEqual(first, { data: { workspaceId: 2345 } });

  // Same id again: a real collision must read as "already there", not an error.
  const repaired = await createWorkspace({
    name: PERSONAL_WORKSPACE_NAME,
    ownerId,
    personal: true,
    workspaceId: 2345
  });
  assert.deepEqual(repaired, { data: { workspaceId: 2345 } });
});

test('createWorkspace assigns a friendly 6-character public id prefixed with W', async () => {
  const ownerId = await makeUser('owner@example.com');
  const created = await createWorkspace({ name: 'Team', ownerId });
  assert.match(await workspacePublicId(created.data.workspaceId), /^W[23456789abcdefghijkmnpqrstuvwxyz]{6}$/);
});

test('createWorkspace regenerates the public id when the drawn one is taken', async () => {
  const ownerId = await makeUser('owner@example.com');
  const first = await createWorkspace({ name: 'First', ownerId });
  const taken = await workspacePublicId(first.data.workspaceId);

  let calls = 0;
  const generateId = () => (calls++ === 0 ? taken : generateShortId('W', 6));
  const second = await createWorkspace({ name: 'Second', ownerId, generateId });

  assert.equal(second.error, undefined);
  assert.equal(calls, 2, 'the collision must trigger exactly one redraw');
  assert.notEqual(await workspacePublicId(second.data.workspaceId), taken);
});

test('deleteWorkspace reports whether a row existed', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const created = await createWorkspace({ name: 'Team', ownerId });

  assert.deepEqual(await deleteWorkspace({ workspaceId: 999999 }), { data: false });
  assert.deepEqual(await deleteWorkspace({ workspaceId: created.data.workspaceId }), { data: true });
});

test('collaborators can be created, fetched, updated and removed', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const memberId = await makeUser('member1@example.com');
  const workspace = await createWorkspace({ name: 'Team', ownerId });
  const workspaceId = workspace.data.workspaceId;

  assert.deepEqual(await getCollaborator({ workspaceId, userId: memberId }), { data: null });

  const created = await createCollaborator({
    workspaceId,
    userId: memberId,
    email: 'member1@example.com',
    role: 'User',
    workspaceName: 'Team'
  });
  assert.deepEqual(created, { data: true });

  const fetched = await getCollaborator({ workspaceId, userId: memberId });
  assert.equal(fetched.data.role, 'User');
  assert.equal(fetched.data.email, 'member1@example.com');

  assert.deepEqual(await updateCollaboratorRole({ workspaceId, userId: memberId, role: 'Admin' }), { data: true });
  assert.equal((await getCollaborator({ workspaceId, userId: memberId })).data.role, 'Admin');

  const byUser = await listCollaboratorsByUser({ userId: memberId });
  assert.equal(byUser.data.length, 1);
  const byWorkspace = await listCollaboratorsByWorkspace({ workspaceId });
  assert.equal(byWorkspace.data.length, 1);

  assert.deepEqual(await deleteCollaborator({ workspaceId, userId: memberId }), { data: true });
  assert.deepEqual(await getCollaborator({ workspaceId, userId: memberId }), { data: null });
});

test('updateCollaboratorRole never creates or overwrites an Owner seat', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const memberId = await makeUser('member1@example.com');
  const workspace = await createWorkspace({ name: 'Team', ownerId });
  const workspaceId = workspace.data.workspaceId;
  await createCollaborator({
    workspaceId,
    userId: ownerId,
    email: 'owner1@example.com',
    role: 'Owner',
    workspaceName: 'Team'
  });
  await createCollaborator({
    workspaceId,
    userId: memberId,
    email: 'member1@example.com',
    role: 'User',
    workspaceName: 'Team'
  });

  // Can't promote a collaborator to Owner through this path...
  assert.deepEqual(await updateCollaboratorRole({ workspaceId, userId: memberId, role: 'Owner' }), {
    error: 'INVALID_ROLE'
  });
  assert.equal((await getCollaborator({ workspaceId, userId: memberId })).data.role, 'User');

  // ...nor demote the existing Owner.
  assert.deepEqual(await updateCollaboratorRole({ workspaceId, userId: ownerId, role: 'Admin' }), { data: false });
  assert.equal((await getCollaborator({ workspaceId, userId: ownerId })).data.role, 'Owner');
});

test('collaborator reads and writes report a malformed user id as an error', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const workspace = await createWorkspace({ name: 'Team', ownerId });
  const workspaceId = workspace.data.workspaceId;
  const badId = Number('not-a-user-id');

  assert.ok((await getCollaborator({ workspaceId, userId: badId })).error);
  assert.ok((await updateCollaboratorRole({ workspaceId, userId: badId, role: 'Admin' })).error);
  assert.ok((await deleteCollaborator({ workspaceId, userId: badId })).error);
});

test('invitations can be created, listed and claimed into a collaborator seat', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const workspace = await createWorkspace({ name: 'Team', ownerId });
  const workspaceId = workspace.data.workspaceId;

  const created = await createInvitation({
    workspaceId,
    email: 'invitee@example.com',
    role: 'User',
    workspaceName: 'Team'
  });
  assert.deepEqual(created, { data: { created: true } });
  const again = await createInvitation({
    workspaceId,
    email: 'invitee@example.com',
    role: 'User',
    workspaceName: 'Team'
  });
  assert.deepEqual(again, { data: { created: false } });

  assert.equal((await listInvitationsByEmail({ email: 'invitee@example.com' })).data.length, 1);
  assert.equal((await listInvitationsByWorkspace({ workspaceId })).data.length, 1);

  const inviteeId = await makeUser('invitee@example.com');
  const claimed = await claimInvitationsForUser({ userId: inviteeId, email: 'invitee@example.com' });
  assert.equal(claimed.data.claimed.length, 1);
  assert.deepEqual(claimed.data.failed, []);

  // Claiming deletes the invitation and seats the collaborator.
  assert.equal((await listInvitationsByEmail({ email: 'invitee@example.com' })).data.length, 0);
  assert.equal((await getCollaborator({ workspaceId, userId: inviteeId })).data.role, 'User');

  const secondInvite = await createInvitation({
    workspaceId,
    email: 'other@example.com',
    role: 'User',
    workspaceName: 'Team'
  });
  assert.deepEqual(secondInvite, { data: { created: true } });
  assert.deepEqual(await deleteInvitation({ workspaceId, email: 'other@example.com' }), { data: true });
});

test('claimInvitationsForUser returns an error when the invitations cannot be read', async () => {
  const result = await withoutTable('invitations', () =>
    claimInvitationsForUser({ userId: 1, email: 'invitee@example.com' })
  );
  assert.match(result.error, /invitations/);
});

test('claimInvitationsForUser reports a seat that could not be created and keeps that invite', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const { workspaceId } = (await createWorkspace({ name: 'Team', ownerId })).data;
  await createInvitation({ workspaceId, email: 'invitee@example.com', role: 'User', workspaceName: 'Team' });
  const inviteeId = await makeUser('invitee@example.com');

  const restore = await failOn('INSERT', 'collaborators');
  try {
    const result = await claimInvitationsForUser({ userId: inviteeId, email: 'invitee@example.com' });
    assert.deepEqual(result.data.claimed, []);
    assert.equal(result.data.failed.length, 1);
    assert.equal(result.data.failed[0].step, 'createCollaborator');
    assert.equal(result.data.failed[0].workspaceId, workspaceId);
    assert.match(result.data.failed[0].error, /query failed/);
  } finally {
    await restore();
  }
  assert.equal((await listInvitationsByEmail({ email: 'invitee@example.com' })).data.length, 1);
});

test('claimInvitationsForUser keeps the seat and reports an invite it could not delete', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const { workspaceId } = (await createWorkspace({ name: 'Team', ownerId })).data;
  await createInvitation({ workspaceId, email: 'invitee@example.com', role: 'User', workspaceName: 'Team' });
  const inviteeId = await makeUser('invitee@example.com');

  const restore = await failOn('DELETE', 'invitations');
  try {
    const result = await claimInvitationsForUser({ userId: inviteeId, email: 'invitee@example.com' });
    assert.equal(result.data.claimed.length, 1);
    assert.equal(result.data.failed.length, 1);
    assert.equal(result.data.failed[0].step, 'deleteInvitation');
    assert.match(result.data.failed[0].error, /query failed/);
  } finally {
    await restore();
  }
  assert.equal((await getCollaborator({ workspaceId, userId: inviteeId })).data.role, 'User');
});

test('claimInvitationsForUser lists the newest invitation last', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const first = (await createWorkspace({ name: 'First', ownerId })).data.workspaceId;
  const second = (await createWorkspace({ name: 'Second', ownerId })).data.workspaceId;
  await createInvitation({ workspaceId: second, email: 'invitee@example.com', role: 'User', workspaceName: 'Second' });
  await createInvitation({ workspaceId: first, email: 'invitee@example.com', role: 'User', workspaceName: 'First' });
  const inviteeId = await makeUser('invitee@example.com');

  const result = await claimInvitationsForUser({ userId: inviteeId, email: 'invitee@example.com' });
  assert.deepEqual(
    result.data.claimed.map((invitation) => invitation.workspaceId),
    [second, first]
  );
  assert.equal(result.data.newestWorkspaceId, first);
});

const inviteWithLink = async ({ workspaceId, email, token, expires, invitedByEmail = 'owner1@example.com' }) => {
  await recordSigninCode({ token, email, expires });
  return replaceInvitationLink({ workspaceId, email, token, expires, invitedByEmail });
};

test('a new invitation link stops the older one, and both still find the invitation', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const { workspaceId } = (await createWorkspace({ name: 'Team', ownerId })).data;
  await createInvitation({ workspaceId, email: 'pat@example.com', role: 'User', workspaceName: 'Team' });
  const firstExpires = Date.now() + 60_000;
  const secondExpires = Date.now() + 120_000;

  assert.deepEqual(
    await inviteWithLink({ workspaceId, email: 'pat@example.com', token: 'first', expires: firstExpires }),
    {
      data: true
    }
  );
  assert.deepEqual(
    await inviteWithLink({
      workspaceId,
      email: 'pat@example.com',
      token: 'second',
      expires: secondExpires,
      invitedByEmail: 'admin@example.com'
    }),
    { data: true }
  );

  assert.equal((await signinCodeExists({ token: 'first' })).data, false);
  assert.equal((await signinCodeExists({ token: 'second' })).data, true);
  for (const token of ['first', 'second']) {
    const found = (await findInvitationByLinkToken({ token })).data;
    assert.equal(found.email, 'pat@example.com');
    assert.equal(found.workspaceName, 'Team');
  }
  assert.equal((await findInvitationByLinkToken({ token: 'unknown' })).data, null);
  const invitation = (await getInvitation({ workspaceId, email: 'pat@example.com' })).data;
  assert.equal(invitation.linkExpiresAt, secondExpires);
  assert.equal(invitation.invitedByEmail, 'admin@example.com');
});

test('replaceInvitationLink refuses a link for an invitation that is gone', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const { workspaceId } = (await createWorkspace({ name: 'Team', ownerId })).data;
  const result = await inviteWithLink({
    workspaceId,
    email: 'pat@example.com',
    token: 't',
    expires: Date.now() + 1000
  });
  assert.equal(result.error, 'NOT_FOUND');
  assert.equal((await getInvitation({ workspaceId, email: 'pat@example.com' })).data, null);
});

test('a deleted invitation forgets its links, but the link still signs in', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const { workspaceId } = (await createWorkspace({ name: 'Team', ownerId })).data;
  await createInvitation({ workspaceId, email: 'pat@example.com', role: 'User', workspaceName: 'Team' });
  await inviteWithLink({ workspaceId, email: 'pat@example.com', token: 't', expires: Date.now() + 60_000 });

  await deleteInvitation({ workspaceId, email: 'pat@example.com' });

  assert.equal((await findInvitationByLinkToken({ token: 't' })).data, null);
  assert.equal((await signinCodeExists({ token: 't' })).data, true);
});

test('expireInvitationLinksForTests ends the current link of every invite to an address', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const { workspaceId } = (await createWorkspace({ name: 'Team', ownerId })).data;
  await createInvitation({ workspaceId, email: 'pat@example.com', role: 'User', workspaceName: 'Team' });
  await inviteWithLink({ workspaceId, email: 'pat@example.com', token: 't', expires: Date.now() + 60_000 });

  assert.deepEqual(await expireInvitationLinksForTests({ email: 'pat@example.com', now: 1000 }), { data: 1 });

  assert.equal((await getInvitation({ workspaceId, email: 'pat@example.com' })).data.linkExpiresAt, 1000);
  assert.equal((await signinCodeExists({ token: 't' })).data, false);
  assert.equal((await findInvitationByLinkToken({ token: 't' })).data.email, 'pat@example.com');
});

test('transferOwnership swaps roles and the workspace owner together, atomically', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const memberId = await makeUser('member1@example.com');
  const workspace = await createWorkspace({ name: 'Team', ownerId });
  const workspaceId = workspace.data.workspaceId;
  await createCollaborator({
    workspaceId,
    userId: ownerId,
    email: 'owner1@example.com',
    role: 'Owner',
    workspaceName: 'Team'
  });
  await createCollaborator({
    workspaceId,
    userId: memberId,
    email: 'member1@example.com',
    role: 'User',
    workspaceName: 'Team'
  });

  const result = await transferOwnership({ workspaceId, fromUserId: ownerId, toUserId: memberId });
  assert.deepEqual(result, { data: true });

  assert.equal((await getCollaborator({ workspaceId, userId: memberId })).data.role, 'Owner');
  assert.equal((await getCollaborator({ workspaceId, userId: ownerId })).data.role, 'Admin');
});

test('ensurePersonalWorkspace creates a personal workspace once and reuses the pointer after', async () => {
  const ownerId = await makeUser('owner1@example.com');

  const created = await ensurePersonalWorkspace({
    userId: ownerId,
    email: 'owner1@example.com',
    personalWorkspaceId: null
  });
  assert.equal(created.data.created, true);
  assert.ok(Number.isSafeInteger(created.data.workspaceId));
  assert.equal((await getCollaborator({ workspaceId: created.data.workspaceId, userId: ownerId })).data.role, 'Owner');

  const reused = await ensurePersonalWorkspace({
    userId: ownerId,
    email: 'owner1@example.com',
    personalWorkspaceId: created.data.workspaceId
  });
  assert.deepEqual(reused, { data: { workspaceId: created.data.workspaceId, created: false } });
});

test('repairPersonalWorkspace recreates a deleted personal workspace at its old id', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const repaired = await repairPersonalWorkspace({
    userId: ownerId,
    email: 'owner1@example.com',
    workspaceId: 2345
  });
  assert.deepEqual(repaired, { data: true });
  assert.equal((await getCollaborator({ workspaceId: 2345, userId: ownerId })).data.role, 'Owner');
});

const withQueue = (run) => async () => {
  const boss = await startScheduler();
  await boss.offWork(STOP_BROWSERS_QUEUE);
  try {
    await run(boss);
  } finally {
    await drainScheduler();
  }
};

test(
  'deleteWorkspaceCascade deletes a workspace without browsers',
  withQueue(async () => {
    const ownerId = await makeUser('owner1@example.com');
    const workspace = await createWorkspace({ name: 'Team', ownerId });
    assert.deepEqual(await deleteWorkspaceCascade({ workspaceId: workspace.data.workspaceId }), { data: true });
  })
);

const seedBrowsers = async (ownerId) => {
  const workspaceId = (await createWorkspace({ name: 'Team', ownerId })).data.workspaceId;
  const database = await getDatabase();
  const browsers = [
    ['running', 'Qrun00001'],
    ['suspended', 'Qsus00001'],
    ['error', 'Qerr00001'],
    ['terminated', 'Qend00001'],
    ['starting', '']
  ];
  for (const [i, [status, internalId]] of browsers.entries()) {
    await database.query(
      `INSERT INTO browser_instances(status,user_id,workspace_id,browser_name,internal_browser_id,public_id,os)
       VALUES($1,$2,$3,$4,$5,$6,'debian-13')`,
      [status, ownerId, workspaceId, `b${i}`, internalId, `Bseed0${i}`]
    );
  }
  return workspaceId;
};

const queuedStops = async (boss) =>
  (await boss.findJobs(STOP_BROWSERS_QUEUE)).map((job) => job.data.browserId).toSorted();

const countBrowsers = async (workspaceId) =>
  (await (await getDatabase()).query('SELECT id FROM browser_instances WHERE workspace_id=$1', [workspaceId])).rows
    .length;

test(
  'deleteWorkspaceCascade queues a stop for each VM of the workspace with the delete',
  withQueue(async (boss) => {
    const ownerId = await makeUser('owner1@example.com');
    const workspaceId = await seedBrowsers(ownerId);
    assert.deepEqual(await deleteWorkspaceCascade({ workspaceId }), { data: true });
    assert.equal(await countBrowsers(workspaceId), 0);
    assert.deepEqual(await queuedStops(boss), ['Qerr00001', 'Qrun00001', 'Qsus00001']);
  })
);

test('deleteWorkspaceCascade starts the scheduler itself before its transaction', async () => {
  try {
    const ownerId = await makeUser('owner1@example.com');
    const workspaceId = await seedBrowsers(ownerId);
    assert.deepEqual(await deleteWorkspaceCascade({ workspaceId }), { data: true });
    assert.equal((await queuedStops(await startScheduler())).length, 3);
  } finally {
    await drainScheduler();
  }
});

test(
  'deleteWorkspaceCascade keeps the rows and queues nothing when the transaction fails',
  withQueue(async (boss) => {
    const ownerId = await makeUser('owner1@example.com');
    const workspaceId = await seedBrowsers(ownerId);
    await (
      await getDatabase()
    ).exec(`
    CREATE FUNCTION fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'commit failed'; END $$;
    CREATE CONSTRAINT TRIGGER fail_commit AFTER DELETE ON workspaces DEFERRABLE INITIALLY DEFERRED
      FOR EACH ROW EXECUTE FUNCTION fail_commit();
  `);
    assert.match((await deleteWorkspaceCascade({ workspaceId })).error, /commit failed/);
    assert.equal(await countBrowsers(workspaceId), 5);
    assert.deepEqual(await queuedStops(boss), []);
  })
);

// A key would stop working anyway, but would come back if the same person were
// invited again; so the key goes with the membership.
test('deleteCollaborator deletes the member’s API keys for that workspace only', async () => {
  const owner = await findOrCreateUser({ email: 'owner1@example.com' });
  const member = await findOrCreateUser({ email: 'member1@example.com' });
  const memberId = member.data.id;
  await ensurePersonalWorkspace({ userId: memberId, email: 'member1@example.com', personalWorkspaceId: null });
  const personal = (await getDatabase()).query('SELECT personal_workspace_id FROM users WHERE id=$1', [memberId]);
  const personalWorkspaceId = (await personal).rows[0].personal_workspace_id;
  const workspace = await createWorkspace({ name: 'Team', ownerId: owner.data.id });
  const { workspaceId } = workspace.data;
  const join = () =>
    createCollaborator({
      workspaceId,
      userId: memberId,
      email: 'member1@example.com',
      role: 'User',
      workspaceName: 'Team'
    });
  await join();
  const teamKey = (await createApiKey({ workspaceId, userId: memberId, name: 'team', expiration: '1d' })).data.apiKey;
  const ownKey = (
    await createApiKey({ workspaceId: personalWorkspaceId, userId: memberId, name: 'own', expiration: '1d' })
  ).data.apiKey;

  assert.deepEqual(await deleteCollaborator({ workspaceId, userId: memberId }), { data: true });
  await join();
  assert.deepEqual(await authenticateApiKey(`Bearer ${teamKey}`), { error: 'UNAUTHORIZED' }, 'must not come back');
  assert.ok((await authenticateApiKey(`Bearer ${ownKey}`)).data, 'keys of other workspaces stay');
});

test('renameWorkspace updates the name everywhere it is shown', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const memberId = await makeUser('member1@example.com');
  const workspace = await createWorkspace({ name: 'Team', ownerId });
  const workspaceId = workspace.data.workspaceId;
  await createCollaborator({
    workspaceId,
    userId: ownerId,
    email: 'owner1@example.com',
    role: 'Owner',
    workspaceName: 'Team'
  });
  await createCollaborator({
    workspaceId,
    userId: memberId,
    email: 'member1@example.com',
    role: 'User',
    workspaceName: 'Team'
  });
  await createInvitation({ workspaceId, email: 'invitee@example.com', role: 'User', workspaceName: 'Team' });

  const renamed = await renameWorkspace({ workspaceId, name: 'Platform' });
  assert.deepEqual(renamed, { data: true });

  const row = (await (await getDatabase()).query('SELECT name FROM workspaces WHERE id=$1', [workspaceId])).rows[0];
  assert.equal(row.name, 'Platform');
  const roster = await listCollaboratorsByWorkspace({ workspaceId });
  assert.deepEqual(
    roster.data.map((c) => c.workspaceName),
    ['Platform', 'Platform']
  );
  const invitations = await listInvitationsByWorkspace({ workspaceId });
  assert.deepEqual(
    invitations.data.map((i) => i.workspaceName),
    ['Platform']
  );
});

test('renameWorkspace leaves a personal workspace and other workspaces alone', async () => {
  const ownerId = await makeUser('owner1@example.com');
  const personal = await ensurePersonalWorkspace({
    userId: ownerId,
    email: 'owner1@example.com',
    personalWorkspaceId: null
  });
  const other = await createWorkspace({ name: 'Other', ownerId });
  await createCollaborator({
    workspaceId: other.data.workspaceId,
    userId: ownerId,
    email: 'owner1@example.com',
    role: 'Owner',
    workspaceName: 'Other'
  });

  const renamed = await renameWorkspace({ workspaceId: personal.data.workspaceId, name: 'Platform' });
  assert.deepEqual(renamed, { data: false });

  const names = (await listCollaboratorsByUser({ userId: ownerId })).data.map((c) => c.workspaceName).sort();
  assert.deepEqual(names, ['Other', PERSONAL_WORKSPACE_NAME]);
});
