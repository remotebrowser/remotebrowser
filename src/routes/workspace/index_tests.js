import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { createSessionCookie } = await import('../../auth/session.js');
const { routes } = await import('./index.js');
const { findOrCreateUser, recordSigninCode } = await import('../../models/users.js');
const { createWorkspace, createCollaborator, createInvitation, replaceInvitationLink } =
  await import('../../models/workspaces.js');
const { resetDatabase } = await import('../../db/test-database.js');

const setupApp = () => {
  const app = new Hono();
  app.route('/workspace', routes);
  return app;
};

let userId;
let userPublicId;
const makeSessionCookie = (over = {}) =>
  createSessionCookie({ publicId: userPublicId, email: 'user@example.com', issuedAt: Date.now(), ...over });

const SHARED_WORKSPACE_ID = 2345;

const ownerSession = (activeWorkspaceId = SHARED_WORKSPACE_ID) =>
  makeSessionCookie({ activeWorkspaceId: activeWorkspaceId });

const makeCollaborator = async ({
  workspaceId = SHARED_WORKSPACE_ID,
  role = 'Owner',
  workspaceName = 'Acme Corp'
} = {}) => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  userId = created.data.id;
  userPublicId = created.data.publicId;
  await createWorkspace({ name: workspaceName, ownerId: userId, workspaceId });
  await createCollaborator({ workspaceId, userId, email: 'user@example.com', role, workspaceName });
};

test('GET /workspace redirects to / and clears a stale active workspace', async () => {
  // The user exists (so requireUser succeeds) but has no seat in 2345 at all.
  const created = await findOrCreateUser({ email: 'user@example.com' });
  userId = created.data.id;
  userPublicId = created.data.publicId;
  const app = setupApp();
  const res = await app.request('/workspace', { headers: { cookie: `session=${ownerSession()}` } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
});

test('GET /workspace shows the roster and pending invites for the active workspace', async () => {
  await makeCollaborator({ role: 'Owner' });
  const app = setupApp();
  const res = await app.request('/workspace', { headers: { cookie: `session=${ownerSession()}` } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /user@example\.com/);
  assert.doesNotMatch(body, /Pending invite/);
  assert.match(body, /href="\/workspace\/invite"/);
  assert.match(body, /href="\/workspace\/delete"/);
  assert.match(body, /class="breadcrumb-switcher-trigger">Acme Corp</);
  assert.match(body, /aria-current="page">Collaborators/);
  assert.doesNotMatch(body, /<a href="\/workspaces">/, 'the Workspaces crumb is gone from the trail');
});

test('GET /workspace sends a personal workspace back to /', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  userId = created.data.id;
  userPublicId = created.data.publicId;
  const app = setupApp();
  const cookie = makeSessionCookie();
  const res = await app.request('/workspace', { headers: { cookie: `session=${cookie}` } });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
});

test('GET /workspace links Make owner and Remove to confirm pages instead of acting at once', async () => {
  await makeCollaborator({ role: 'Owner' });
  const other = await findOrCreateUser({ email: 'other@example.com' });
  await createCollaborator({
    workspaceId: SHARED_WORKSPACE_ID,
    userId: other.data.id,
    email: 'other@example.com',
    role: 'User',
    workspaceName: 'Acme Corp'
  });
  const app = setupApp();
  const res = await app.request('/workspace', { headers: { cookie: `session=${ownerSession()}` } });
  const body = await res.text();
  assert.match(body, new RegExp(`href="/workspace/transfer\\?publicId=${other.data.publicId}"`));
  assert.match(body, new RegExp(`href="/workspace/${other.data.publicId}/remove"`));
  assert.doesNotMatch(body, /action="\/workspace\/transfer"/);
  assert.doesNotMatch(body, /action="\/workspace\/[^"]+\/remove"/);
});

test('GET /workspace links Leave workspace to a confirm page', async () => {
  await makeCollaborator({ role: 'User' });
  const app = setupApp();
  const res = await app.request('/workspace', { headers: { cookie: `session=${ownerSession()}` } });
  const body = await res.text();
  assert.match(body, new RegExp(`href="/workspace/${userPublicId}/remove">Leave workspace<`));
  assert.doesNotMatch(body, /action="\/workspace\/[^"]+\/remove"/);
});

test('GET /workspace shows the Rename link to the Owner only', async () => {
  await makeCollaborator({ role: 'Owner' });
  const owner = await (
    await setupApp().request('/workspace', { headers: { cookie: `session=${ownerSession()}` } })
  ).text();
  assert.match(owner, /href="\/workspace\/rename"/);
  await resetDatabase();
  await makeCollaborator({ role: 'Admin' });
  const admin = await (
    await setupApp().request('/workspace', { headers: { cookie: `session=${ownerSession()}` } })
  ).text();
  assert.doesNotMatch(admin, /href="\/workspace\/rename"/);
});

const inviteWithLink = async ({ email, expires, invitedByEmail = 'user@example.com' }) => {
  await createInvitation({ workspaceId: SHARED_WORKSPACE_ID, email, role: 'User', workspaceName: 'Acme Corp' });
  const token = `token-${email}`;
  await recordSigninCode({ token, email, expires });
  await replaceInvitationLink({ workspaceId: SHARED_WORKSPACE_ID, email, token, expires, invitedByEmail });
};

const clock = (ms) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

const collaboratorsPage = async (query = '') =>
  (
    await (await setupApp().request(`/workspace${query}`, { headers: { cookie: `session=${ownerSession()}` } })).text()
  ).replace(/\s+/g, ' ');

const rowFor = (body, email) => {
  const rows = body.match(/<tr[\s\S]*?<\/tr>/g) || [];
  return rows.find((row) => row.includes(email)) || '';
};

test('GET /workspace shows a pending invite with its role, link time, Resend and Delete', async () => {
  await makeCollaborator({ role: 'Owner' });
  const expires = Date.now() + 4 * 60_000;
  await inviteWithLink({ email: 'pat@example.com', expires });

  const row = rowFor(await collaboratorsPage(), 'pat@example.com');

  assert.match(row, /Pending invite/);
  assert.match(
    row,
    new RegExp(
      `Link works until <time datetime="${new Date(expires).toISOString()}" data-clock>${clock(expires)}</time>`
    )
  );
  assert.match(row, />\s*User\s*</);
  assert.match(row, /action="\/workspace\/invite\/resend"/);
  assert.match(row, /name="email" value="pat@example.com"/);
  assert.match(row, />Resend</);
  assert.match(row, /action="\/workspace\/invite\/delete"/);
  assert.match(row, />Delete</);
  assert.doesNotMatch(row, /Invited by/, 'the viewer sent this invite');
  assert.doesNotMatch(row, /Link expired/);
});

test('GET /workspace names the inviter of a pending invite when it is someone else', async () => {
  await makeCollaborator({ role: 'Owner' });
  await inviteWithLink({ email: 'pat@example.com', expires: Date.now() + 60_000, invitedByEmail: 'sam@example.com' });
  assert.match(rowFor(await collaboratorsPage(), 'pat@example.com'), /Invited by sam@example\.com/);
});

test('GET /workspace marks an expired link and makes Resend invite the main button', async () => {
  await makeCollaborator({ role: 'Owner' });
  const expires = Date.now() - 60_000;
  await inviteWithLink({ email: 'pat@example.com', expires, invitedByEmail: 'sam@example.com' });

  const row = rowFor(await collaboratorsPage(), 'pat@example.com');

  assert.match(row, /Link expired/);
  assert.match(
    row,
    new RegExp(`Invited by sam@example\\.com · link expired at <time[^>]*>${clock(expires)}</time>\\.`)
  );
  assert.match(row, /The invite still works: they can sign in with this address, or you can resend\./);
  assert.match(row, /class="btn-primary">Resend invite</);
  assert.match(row, />Delete</);
  assert.doesNotMatch(row, /Link works until/);
});

test('GET /workspace treats an invite with no recorded link as expired', async () => {
  await makeCollaborator({ role: 'Owner' });
  await createInvitation({
    workspaceId: SHARED_WORKSPACE_ID,
    email: 'pat@example.com',
    role: 'User',
    workspaceName: 'Acme Corp'
  });
  const row = rowFor(await collaboratorsPage(), 'pat@example.com');
  assert.match(row, /Link expired\. The invite still works/);
});

test('GET /workspace says who was invited and until when the link works', async () => {
  await makeCollaborator({ role: 'Owner' });
  const expires = Date.now() + 60_000;
  await inviteWithLink({ email: 'pat@example.com', expires });
  const body = await collaboratorsPage('?invited=pat%40example.com');
  assert.match(
    body,
    new RegExp(
      `role="status"[^>]*> <p> ?Invited 1 person as User\\. The link works until <time[^>]*>${clock(expires)}</time>\\.`
    )
  );
});

test('GET /workspace says a new link was sent and the old one stopped', async () => {
  await makeCollaborator({ role: 'Owner' });
  const expires = Date.now() + 60_000;
  await inviteWithLink({ email: 'pat@example.com', expires });
  const body = await collaboratorsPage('?resent=pat%40example.com');
  assert.match(
    body,
    new RegExp(
      `Sent a new link to pat@example\\.com\\. It works until <time[^>]*>${clock(expires)}</time>\\. The old link no longer works\\.`
    )
  );
});

test('GET /workspace says the invite was deleted and links to Invite again', async () => {
  await makeCollaborator({ role: 'Owner' });
  const body = await collaboratorsPage('?deleted=pat%40example.com');
  assert.match(body, /Deleted the invite for pat@example\.com\./);
  assert.match(body, /href="\/workspace\/invite\?email=pat%40example\.com">Invite again</);
});

test('GET /workspace shows no message the invites do not back up', async () => {
  await makeCollaborator({ role: 'Owner' });
  await inviteWithLink({ email: 'pat@example.com', expires: Date.now() + 60_000 });
  const invitedNobody = await collaboratorsPage('?invited=sam%40example.com');
  assert.doesNotMatch(invitedNobody, /Invited 1 person/);
  const deletedButPending = await collaboratorsPage('?deleted=pat%40example.com');
  assert.doesNotMatch(deletedButPending, /Deleted the invite/);
  const notAnAddress = await collaboratorsPage('?deleted=%3Cb%3E');
  assert.doesNotMatch(notAnAddress, /Deleted the invite/);
});

test('GET /workspace shows no invites or messages to a User', async () => {
  await makeCollaborator({ role: 'User' });
  await inviteWithLink({ email: 'pat@example.com', expires: Date.now() + 60_000 });
  const body = await collaboratorsPage('?invited=pat%40example.com');
  assert.doesNotMatch(body, /pat@example\.com/);
});
