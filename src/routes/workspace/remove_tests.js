import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { sign } = await import('../../auth/signing.js');
const { createSessionCookie } = await import('../../auth/session.js');
const { routes } = await import('./remove.js');
const { onRecheckApiSessions } = await import('../api/sessions.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { createWorkspace, createCollaborator, getCollaborator } = await import('../../models/workspaces.js');
const { resetDatabase } = await import('../../db/test-database.js');

test.afterEach(async () => resetDatabase());

const setupApp = () => {
  const app = new Hono();
  app.route('/workspace', routes);
  return app;
};

const makeSessionCookie = (publicId, over = {}) =>
  createSessionCookie({ publicId, email: 'user@example.com', issuedAt: Date.now(), ...over });
// Mirrors csrf.js's CSRF token TTL so the minted token is unexpired when verified.
const CSRF_TTL_MS = 15 * 60 * 1000;
const makeCsrfToken = (csrfId) => {
  const expires = Date.now() + CSRF_TTL_MS;
  return `${expires}.${sign(`csrf.${csrfId}.${expires}`)}`;
};

const SHARED_WORKSPACE_ID = 2345;

// Seeds a real user + collaborator seat, one FK step at a time. Returns the
// generated user id and its public id (the one the URL carries).
const makeSeat = async ({ email, workspaceId = SHARED_WORKSPACE_ID, role, workspaceName = 'Acme Corp' }) => {
  const created = await findOrCreateUser({ email });
  const userId = created.data.id;
  await createCollaborator({ workspaceId, userId, email, role, workspaceName });
  return { id: userId, publicId: created.data.publicId };
};

const ownerSession = (publicId, activeWorkspaceId = SHARED_WORKSPACE_ID) =>
  makeSessionCookie(publicId, { activeWorkspaceId });

test('POST /workspace/:userId/remove lets a collaborator remove themselves from the active workspace', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const userId = created.data.id;
  await createWorkspace({ name: 'Acme Corp', ownerId: userId, workspaceId: SHARED_WORKSPACE_ID });
  await createCollaborator({
    workspaceId: SHARED_WORKSPACE_ID,
    userId,
    email: 'user@example.com',
    role: 'User',
    workspaceName: 'Acme Corp'
  });

  const app = setupApp();
  const csrfId = 'a'.repeat(32);
  // Their API keys go with them, so open CDP sessions must check their keys at once.
  let rechecks = 0;
  const stopListening = onRecheckApiSessions(() => {
    rechecks += 1;
  });
  /** @type {Response} */
  let res;
  try {
    res = await app.request(`/workspace/${created.data.publicId}/remove`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'cookie': `session=${ownerSession(created.data.publicId)}; csrf_id=${csrfId}`
      },
      body: new URLSearchParams({ workspace: SHARED_WORKSPACE_ID, csrf: makeCsrfToken(csrfId) }).toString()
    });
  } finally {
    stopListening();
  }
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/workspaces');
  assert.equal((await getCollaborator({ workspaceId: SHARED_WORKSPACE_ID, userId })).data, null);
  assert.equal(rechecks, 1);
});

test('POST /workspace/:userId/remove blocks removing the Owner', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const userId = created.data.id;
  await createWorkspace({ name: 'Acme Corp', ownerId: userId, workspaceId: SHARED_WORKSPACE_ID });
  await createCollaborator({
    workspaceId: SHARED_WORKSPACE_ID,
    userId,
    email: 'user@example.com',
    role: 'Owner',
    workspaceName: 'Acme Corp'
  });

  const app = setupApp();
  const csrfId = 'a'.repeat(32);
  const res = await app.request(`/workspace/${created.data.publicId}/remove`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'cookie': `session=${ownerSession(created.data.publicId)}; csrf_id=${csrfId}`
    },
    body: new URLSearchParams({ workspace: SHARED_WORKSPACE_ID, csrf: makeCsrfToken(csrfId) }).toString()
  });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /transfer ownership/i);
  assert.ok((await getCollaborator({ workspaceId: SHARED_WORKSPACE_ID, userId })).data, 'the Owner seat must survive');
});

test('POST /workspace/:userId/remove forbids a User removing someone else', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const userId = created.data.id;
  await createWorkspace({ name: 'Acme Corp', ownerId: userId, workspaceId: SHARED_WORKSPACE_ID });
  await createCollaborator({
    workspaceId: SHARED_WORKSPACE_ID,
    userId,
    email: 'user@example.com',
    role: 'User',
    workspaceName: 'Acme Corp'
  });
  const { id: otherUserId, publicId: otherPublicId } = await makeSeat({ email: 'other@example.com', role: 'User' });

  const app = setupApp();
  const csrfId = 'a'.repeat(32);
  const res = await app.request(`/workspace/${otherPublicId}/remove`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'cookie': `session=${ownerSession(created.data.publicId)}; csrf_id=${csrfId}`
    },
    body: new URLSearchParams({ workspace: SHARED_WORKSPACE_ID, csrf: makeCsrfToken(csrfId) }).toString()
  });
  assert.equal(res.status, 403);
  assert.ok(
    (await getCollaborator({ workspaceId: SHARED_WORKSPACE_ID, userId: otherUserId })).data,
    'the target must survive a forbidden attempt'
  );
});

test('POST /workspace/:userId/remove answers a malformed id with 400, not a 500', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const userId = created.data.id;
  await createWorkspace({ name: 'Acme Corp', ownerId: userId, workspaceId: SHARED_WORKSPACE_ID });
  await createCollaborator({
    workspaceId: SHARED_WORKSPACE_ID,
    userId,
    email: 'user@example.com',
    role: 'User',
    workspaceName: 'Acme Corp'
  });

  const app = setupApp();
  const csrfId = 'a'.repeat(32);
  const res = await app.request('/workspace/not-a-number/remove', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'cookie': `session=${ownerSession(created.data.publicId)}; csrf_id=${csrfId}`
    },
    body: new URLSearchParams({ workspace: SHARED_WORKSPACE_ID, csrf: makeCsrfToken(csrfId) }).toString()
  });
  assert.equal(res.status, 400);
});

test('POST /workspace/:userId/remove sends a personal workspace back to /', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const userId = created.data.id;
  const app = setupApp();
  const csrfId = 'a'.repeat(32);
  const cookie = makeSessionCookie(created.data.publicId);
  const res = await app.request(`/workspace/${created.data.publicId}/remove`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'cookie': `session=${cookie}; csrf_id=${csrfId}`
    },
    body: new URLSearchParams({ workspace: 9999, csrf: makeCsrfToken(csrfId) }).toString()
  });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
});

test('POST /workspace/:userId/remove refuses a submission for a workspace the visitor is no longer active in', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const userId = created.data.id;
  await createWorkspace({ name: 'Acme Corp', ownerId: userId, workspaceId: SHARED_WORKSPACE_ID });
  await createCollaborator({
    workspaceId: SHARED_WORKSPACE_ID,
    userId,
    email: 'user@example.com',
    role: 'User',
    workspaceName: 'Acme Corp'
  });

  const app = setupApp();
  const csrfId = 'a'.repeat(32);
  const res = await app.request(`/workspace/${created.data.publicId}/remove`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'cookie': `session=${ownerSession(created.data.publicId)}; csrf_id=${csrfId}`
    },
    body: new URLSearchParams({ workspace: 9999, csrf: makeCsrfToken(csrfId) }).toString()
  });
  assert.equal(res.status, 409);
  assert.ok(
    (await getCollaborator({ workspaceId: SHARED_WORKSPACE_ID, userId })).data,
    'a rejected submission must write nothing'
  );
});

const seedWorkspace = async (role) => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  await createWorkspace({ name: 'Acme Corp', ownerId: created.data.id, workspaceId: SHARED_WORKSPACE_ID });
  await createCollaborator({
    workspaceId: SHARED_WORKSPACE_ID,
    userId: created.data.id,
    email: 'user@example.com',
    role,
    workspaceName: 'Acme Corp'
  });
  return created.data;
};

test('GET /workspace/:userId/remove asks an Admin to confirm removing someone and removes nothing', async () => {
  const me = await seedWorkspace('Owner');
  const { id: otherUserId, publicId: otherPublicId } = await makeSeat({ email: 'other@example.com', role: 'User' });
  const app = setupApp();
  const res = await app.request(`/workspace/${otherPublicId}/remove`, {
    headers: { cookie: `session=${ownerSession(me.publicId)}` }
  });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Remove other@example\.com/);
  assert.match(body, /lose access/i);
  assert.match(body, new RegExp(`action="/workspace/${otherPublicId}/remove"`));
  assert.match(body, /name="workspace" value="2345"/);
  assert.match(body, /href="\/workspace" class="btn-secondary">Cancel</);
  assert.ok((await getCollaborator({ workspaceId: SHARED_WORKSPACE_ID, userId: otherUserId })).data);
});

test('GET /workspace/:userId/remove asks a collaborator to confirm leaving', async () => {
  const me = await seedWorkspace('User');
  const app = setupApp();
  const res = await app.request(`/workspace/${me.publicId}/remove`, {
    headers: { cookie: `session=${ownerSession(me.publicId)}` }
  });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Leave Acme Corp/);
  assert.match(body, />Leave workspace</);
});

test('GET /workspace/:userId/remove applies the same checks as the POST', async () => {
  const me = await seedWorkspace('User');
  const { publicId: otherPublicId } = await makeSeat({ email: 'other@example.com', role: 'User' });
  const app = setupApp();
  const res = await app.request(`/workspace/${otherPublicId}/remove`, {
    headers: { cookie: `session=${ownerSession(me.publicId)}` }
  });
  assert.equal(res.status, 403);
  assert.match(await res.text(), /Only an Admin or Owner/);
});
