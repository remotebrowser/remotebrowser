import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { createSessionCookie } = await import('../auth/session.js');
const { routes } = await import('./dev.js');
const { findOrCreateUser } = await import('../models/users.js');
const { ensurePersonalWorkspace, createWorkspace, createInvitation, replaceInvitationLink, getInvitation } =
  await import('../models/workspaces.js');
const { recordSigninCode, signinCodeExists } = await import('../models/users.js');
const { listBrowserInstancesByWorkspace } = await import('../models/browsers.js');

const setupApp = () => {
  const app = new Hono();
  app.route('/dev', routes);
  return app;
};

test('POST /dev/browsers seeds running browsers in the personal workspace of the signed-in user', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const personal = await ensurePersonalWorkspace({
    userId: created.data.id,
    email: 'user@example.com',
    personalWorkspaceId: null
  });
  const cookie = createSessionCookie({
    publicId: created.data.publicId,
    email: 'user@example.com',
    issuedAt: Date.now()
  });
  const res = await setupApp().request('/dev/browsers?count=3', {
    method: 'POST',
    headers: { cookie: `session=${cookie}` }
  });
  assert.equal(res.status, 200);
  const { publicIds } = await res.json();
  assert.equal(publicIds.length, 3);
  const seeded = (await listBrowserInstancesByWorkspace({ workspaceId: personal.data.workspaceId })).data;
  assert.deepEqual(
    seeded.map((browser) => browser.status),
    ['running', 'running', 'running']
  );
});

test('POST /dev/browsers needs a signed-in user', async () => {
  const res = await setupApp().request('/dev/browsers', { method: 'POST' });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin');
});

test('POST /dev/invitations/expire ends the current link of an invite', async () => {
  const ownerId = (await findOrCreateUser({ email: 'owner@example.com' })).data.id;
  const { workspaceId } = (await createWorkspace({ name: 'Team', ownerId })).data;
  await createInvitation({ workspaceId, email: 'pat@example.com', role: 'User', workspaceName: 'Team' });
  const expires = Date.now() + 60_000;
  await recordSigninCode({ token: 't', email: 'pat@example.com', expires });
  await replaceInvitationLink({
    workspaceId,
    email: 'pat@example.com',
    token: 't',
    expires,
    invitedByEmail: 'owner@example.com'
  });

  const res = await setupApp().request('/dev/invitations/expire?email=Pat%40Example.com', { method: 'POST' });

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { expired: 1 });
  assert.ok((await getInvitation({ workspaceId, email: 'pat@example.com' })).data.linkExpiresAt <= Date.now());
  assert.equal((await signinCodeExists({ token: 't' })).data, false);
});

test('POST /dev/invitations/expire needs an email', async () => {
  const res = await setupApp().request('/dev/invitations/expire', { method: 'POST' });
  assert.equal(res.status, 400);
});
