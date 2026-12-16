import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { sign } = await import('../../auth/signing.js');
const { createSessionCookie } = await import('../../auth/session.js');
const { routes } = await import('./rename.js');
const { routes: deleteRoutes } = await import('./delete.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { createWorkspace, createCollaborator, ensurePersonalWorkspace, getCollaborator, workspaceExists } =
  await import('../../models/workspaces.js');
const { resetDatabase } = await import('../../db/test-database.js');
const { drainScheduler } = await import('../../scheduler.js');

test.afterEach(async () => {
  await drainScheduler();
  await resetDatabase();
});

const setupApp = () => {
  const app = new Hono();
  app.route('/workspace', routes);
  return app;
};

let userId;
let userPublicId;
const makeSessionCookie = (over = {}) =>
  createSessionCookie({ publicId: userPublicId, email: 'user@example.com', issuedAt: Date.now(), ...over });
const CSRF_TTL_MS = 15 * 60 * 1000;
const makeCsrfToken = (csrfId) => {
  const expires = Date.now() + CSRF_TTL_MS;
  return `${expires}.${sign(`csrf.${csrfId}.${expires}`)}`;
};

const SHARED_WORKSPACE_ID = 2345;

const makeCollaborator = async ({ role }) => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  userId = created.data.id;
  userPublicId = created.data.publicId;
  await createWorkspace({ name: 'Acme Corp', ownerId: userId, workspaceId: SHARED_WORKSPACE_ID });
  await createCollaborator({
    workspaceId: SHARED_WORKSPACE_ID,
    userId,
    email: 'user@example.com',
    role,
    workspaceName: 'Acme Corp'
  });
};

const session = () => makeSessionCookie({ activeWorkspaceId: SHARED_WORKSPACE_ID });

const postRename = (app, { name, workspace = SHARED_WORKSPACE_ID, cookie = session(), csrfId = 'a'.repeat(32) }) =>
  app.request('/workspace/rename', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'cookie': `session=${cookie}; csrf_id=${csrfId}`
    },
    body: new URLSearchParams({ name, workspace, csrf: makeCsrfToken(csrfId) }).toString()
  });

const currentName = async () =>
  (await getCollaborator({ workspaceId: SHARED_WORKSPACE_ID, userId })).data.workspaceName;

test('GET /workspace/rename requires Owner', async () => {
  await makeCollaborator({ role: 'Admin' });
  const res = await setupApp().request('/workspace/rename', { headers: { cookie: `session=${session()}` } });
  assert.equal(res.status, 403);
});

test('GET /workspace/rename shows the current name in a form', async () => {
  await makeCollaborator({ role: 'Owner' });
  const res = await setupApp().request('/workspace/rename', { headers: { cookie: `session=${session()}` } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /action="\/workspace\/rename"/);
  assert.match(body, /<input[^>]*name="name"[^>]*value="Acme Corp"/);
  assert.match(body, /maxlength="80"/);
  assert.match(body, new RegExp(`name="workspace" value="${SHARED_WORKSPACE_ID}"`));
  assert.match(body, /href="\/workspace" class="btn-secondary">Cancel/);
  assert.match(body, /aria-current="page">\s*Rename/);
});

test('POST /workspace/rename renames the workspace and returns to its collaborators', async () => {
  await makeCollaborator({ role: 'Owner' });
  const res = await postRename(setupApp(), { name: '  Platform  ' });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/workspace');
  assert.equal(await currentName(), 'Platform');
});

test('POST /workspace/rename rejects a blank or too long name and keeps the old one', async () => {
  await makeCollaborator({ role: 'Owner' });
  for (const name of ['   ', 'x'.repeat(81)]) {
    const res = await postRename(setupApp(), { name });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /A workspace name \(up to 80 characters\) is required\./);
  }
  assert.equal(await currentName(), 'Acme Corp');
});

test('POST /workspace/rename requires Owner', async () => {
  await makeCollaborator({ role: 'Admin' });
  const res = await postRename(setupApp(), { name: 'Platform' });
  assert.equal(res.status, 403);
  assert.equal(await currentName(), 'Acme Corp');
});

test('POST /workspace/rename rejects a missing or invalid CSRF token', async () => {
  await makeCollaborator({ role: 'Owner' });
  const res = await setupApp().request('/workspace/rename', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'cookie': `session=${session()}` },
    body: new URLSearchParams({ name: 'Platform', workspace: SHARED_WORKSPACE_ID, csrf: 'bogus' }).toString()
  });
  assert.equal(res.status, 403);
  assert.equal(await currentName(), 'Acme Corp');
});

test('POST /workspace/rename refuses a form shown for another workspace', async () => {
  await makeCollaborator({ role: 'Owner' });
  const res = await postRename(setupApp(), { name: 'Platform', workspace: 9999 });
  assert.equal(res.status, 409);
  assert.equal(await currentName(), 'Acme Corp');
});

test('a personal workspace can be neither reached nor renamed through the rename page', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  userId = created.data.id;
  userPublicId = created.data.publicId;
  const personal = await ensurePersonalWorkspace({ userId, email: 'user@example.com', personalWorkspaceId: null });
  const cookie = makeSessionCookie();
  const app = setupApp();
  const shown = await app.request('/workspace/rename', { headers: { cookie: `session=${cookie}` } });
  assert.equal(shown.status, 303);
  assert.equal(shown.headers.get('location'), '/');
  const submitted = await postRename(app, { name: 'Platform', workspace: personal.data.workspaceId, cookie });
  assert.equal(submitted.status, 303);
  assert.equal(submitted.headers.get('location'), '/');
  const row = await getCollaborator({ workspaceId: personal.data.workspaceId, userId });
  assert.equal(row.data.workspaceName, 'Personal');
});

test('after a rename, deleting asks for the new name', async () => {
  await makeCollaborator({ role: 'Owner' });
  const app = setupApp();
  app.route('/workspace', deleteRoutes);
  await postRename(app, { name: 'Platform' });
  const deleteWith = (name) =>
    app.request('/workspace/delete', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'cookie': `session=${session()}; csrf_id=${'a'.repeat(32)}`
      },
      body: new URLSearchParams({
        name,
        workspace: SHARED_WORKSPACE_ID,
        csrf: makeCsrfToken('a'.repeat(32))
      }).toString()
    });
  assert.equal((await deleteWith('Acme Corp')).status, 400);
  assert.equal((await deleteWith('Platform')).status, 303);
  assert.equal((await workspaceExists({ workspaceId: SHARED_WORKSPACE_ID })).data, false);
});
