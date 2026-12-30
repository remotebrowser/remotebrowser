import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { consola } from 'consola/basic';

process.env.PGLITE_DATA_DIR = 'memory://';

const { sign } = await import('../auth/signing.js');
const { createSessionCookie, readSessionCookie } = await import('../auth/session.js');
const { createNonce } = await import('../auth/nonce.js');
const { client } = await import('../middleware/client.js');
const { withoutTable } = await import('../db/test-database.js');
const { routes } = await import('./continue.js');
const { getUser, getUserByPublicId, findOrCreateUser, recordSigninCode } = await import('../models/users.js');
const {
  getCollaborator,
  ensurePersonalWorkspace,
  createInvitation,
  listInvitationsByEmail,
  createWorkspace,
  replaceInvitationLink,
  deleteInvitation
} = await import('../models/workspaces.js');

const setupApp = () => {
  const app = new Hono();
  app.use('*', client);
  app.route('/continue', routes);
  return app;
};

const makeSessionCookie = (publicId) =>
  createSessionCookie({ publicId, email: 'user@example.com', issuedAt: Date.now() });

// Mirrors csrf.js's CSRF token TTL so the minted token is unexpired when verified.
const CSRF_TTL_MS = 15 * 60 * 1000;
const makeCsrfToken = (csrfId) => {
  const expires = Date.now() + CSRF_TTL_MS;
  return `${expires}.${sign(`csrf.${csrfId}.${expires}`)}`;
};

// Seeds a fresh sign-in nonce the same way /sent does, so the route's
// verification has a real nonce to consume.
const makeNonce = async (email) => {
  const { token, expires, nonce } = createNonce(email);
  await recordSigninCode({ token, email, expires });
  return nonce;
};

const postContinue = (app, csrfId, body = {}, headers = {}) =>
  app.request('/continue', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'cookie': `csrf_id=${csrfId}`, ...headers },
    body: new URLSearchParams({
      email: 'user@example.com',
      nonce: 'placeholder',
      csrf: makeCsrfToken(csrfId),
      ...body
    }).toString()
  });

const sessionFromResponse = (res) => {
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('session='));
  if (!cookie) return null;
  const match = cookie.match(/^session=([^;]*)/);
  return match ? readSessionCookie(decodeURIComponent(match[1])) : null;
};

const makeSigninEmailCookie = (email) => {
  const expires = Date.now() + 60_000;
  const emailB64 = Buffer.from(email).toString('base64url');
  return `signin_email=${expires}.${emailB64}.${sign(`signinemail.${expires}.${emailB64}`)}`;
};

const expiredNonce = async (email) => {
  const { nonce, expires } = createNonce(email);
  return nonce.replace(String(expires), String(Date.now() - 1000));
};

test('GET /continue renders the form for a live link, reflecting the nonce query param', async () => {
  const nonce = await makeNonce('user@example.com');
  const app = setupApp();
  const res = await app.request(`/continue?nonce=${nonce}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, new RegExp(`name="nonce" value="${nonce}"`));
  assert.match(html, /Almost there/);
});

for (const [name, nonce] of [
  ['missing', null],
  ['malformed', 'abc123'],
  ['expired', await expiredNonce('user@example.com')]
]) {
  test(`GET /continue shows the invalid-link state right away when the link is ${name}`, async () => {
    const app = setupApp();
    const res = await app.request(nonce ? `/continue?nonce=${nonce}` : '/continue');
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /sign-in link is invalid or has expired/);
    assert.doesNotMatch(html, /Almost there/);
    assert.doesNotMatch(html, /action="\/continue"/);
    assert.match(html, /href="\/signin"/);
  });
}

test('GET /continue shows the invalid-link state for a link that was already used', async () => {
  const nonce = await makeNonce('user@example.com');
  const app = setupApp();
  assert.equal((await postContinue(app, 'a'.repeat(32), { nonce })).status, 303);

  const res = await app.request(`/continue?nonce=${nonce}`);
  assert.match(await res.text(), /sign-in link is invalid or has expired/);
});

test('GET /continue does not consume a live link', async () => {
  const nonce = await makeNonce('user@example.com');
  const app = setupApp();
  await app.request(`/continue?nonce=${nonce}`);
  assert.equal((await postContinue(app, 'a'.repeat(32), { nonce })).status, 303);
});

test('GET /continue offers to send a new link to the email from the sign-in cookie', async () => {
  const app = setupApp();
  const res = await app.request(`/continue?nonce=${await expiredNonce('user@example.com')}`, {
    headers: { cookie: makeSigninEmailCookie('user@example.com') }
  });
  const html = await res.text();
  assert.match(html, /<form method="post" action="\/sent"/);
  assert.match(html, /name="email" value="user@example.com"/);
  assert.match(html, /name="csrf" value="[^"]+"/);
  assert.match(html, /Send a new link/);
});

test('GET /continue sends a signed-in user to / when the link is missing', async () => {
  // A real user row: a session naming nobody is treated as signed out.
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const app = setupApp();
  const res = await app.request('/continue', {
    headers: { cookie: `session=${makeSessionCookie(created.data.publicId)}` }
  });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
});

const inviteToAcme = async (email) => {
  const inviter = await findOrCreateUser({ email: 'inviter@example.com' });
  await createWorkspace({ name: 'Acme Corp', ownerId: inviter.data.id, workspaceId: 2002 });
  await createInvitation({ workspaceId: 2002, email, role: 'User', workspaceName: 'Acme Corp' });
};

test('GET /continue joins a signed-in invitee and lands on /workspaces with the workspace active', async () => {
  const invitee = await findOrCreateUser({ email: 'user@example.com' });
  await inviteToAcme('user@example.com');
  const nonce = await makeNonce('user@example.com');
  const app = setupApp();

  const res = await app.request(`/continue?nonce=${nonce}`, {
    headers: { cookie: `session=${makeSessionCookie(invitee.data.publicId)}` }
  });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/workspaces');
  assert.equal(sessionFromResponse(res).activeWorkspaceId, 2002);
  assert.equal((await getCollaborator({ workspaceId: 2002, userId: invitee.data.id })).data.role, 'User');
  assert.deepEqual((await listInvitationsByEmail({ email: 'user@example.com' })).data, []);
  const replay = await postContinue(app, 'a'.repeat(32), { nonce });
  assert.equal(replay.status, 401);
});

test('GET /continue with a plain sign-in link sends a signed-in user to /', async () => {
  const user = await findOrCreateUser({ email: 'user@example.com' });
  const nonce = await makeNonce('user@example.com');
  const res = await setupApp().request(`/continue?nonce=${nonce}`, {
    headers: { cookie: `session=${makeSessionCookie(user.data.publicId)}` }
  });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
});

test('GET /continue refuses an invite link for another account and claims nothing', async () => {
  const other = await findOrCreateUser({ email: 'other@example.com' });
  await inviteToAcme('user@example.com');
  const nonce = await makeNonce('user@example.com');

  const res = await setupApp().request(`/continue?nonce=${nonce}`, {
    headers: { cookie: `session=${makeSessionCookie(other.data.publicId)}` }
  });
  assert.equal(res.status, 403);
  const html = await res.text();
  assert.match(html, /This link is not valid for this account/);
  assert.match(html, /signed in as <strong>other@example.com<\/strong>/);
  assert.match(html, /<form method="post" action="\/signout"/);
  assert.match(html, new RegExp(`name="next" value="/continue\\?nonce=${nonce}"`));
  assert.equal((await getCollaborator({ workspaceId: 2002, userId: other.data.id })).data, null);
  assert.equal((await listInvitationsByEmail({ email: 'user@example.com' })).data.length, 1);
  assert.equal((await postContinue(setupApp(), 'a'.repeat(32), { nonce })).status, 303);
});

test('POST /continue rejects a missing or invalid CSRF token', async () => {
  const app = setupApp();
  const res = await postContinue(app, 'unused', { csrf: 'bogus' });
  assert.equal(res.status, 403);
  assert.match(await res.text(), /Your session expired/);
});

test('POST /continue rejects a missing nonce', async () => {
  const app = setupApp();
  const res = await postContinue(app, 'a'.repeat(32), { nonce: '' });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /sign-in link is invalid or has expired/);
});

test('POST /continue signs the user in and redirects to /', async () => {
  const nonce = await makeNonce('user@example.com');
  const app = setupApp();
  const res = await postContinue(app, 'a'.repeat(32), { nonce });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
  const cookies = res.headers.getSetCookie();
  assert.ok(cookies.some((c) => c.startsWith('session=')));
  assert.ok(cookies.some((c) => c.startsWith('signin_email=;')));
  assert.equal(typeof sessionFromResponse(res).publicId, 'string', 'the new session must carry a public id');
});

test('POST /continue records user access using the signed-in id and email', async () => {
  const nonce = await makeNonce('user@example.com');
  const app = setupApp();
  const res = await postContinue(app, 'a'.repeat(32), { nonce });
  assert.equal(res.status, 303);

  const session = sessionFromResponse(res);
  const user = await getUserByPublicId({ publicId: session.publicId });
  assert.equal(user.data.email, 'user@example.com');
});

// Build workspace preemptively; GET / would create one if this fails.
test('POST /continue gives a brand-new user their personal workspace', async () => {
  const nonce = await makeNonce('user@example.com');
  const app = setupApp();
  const res = await postContinue(app, 'a'.repeat(32), { nonce });

  const session = sessionFromResponse(res);
  const user = await getUserByPublicId({ publicId: session.publicId });
  assert.ok(Number.isSafeInteger(user.data.personalWorkspaceId));
  const seat = await getCollaborator({ workspaceId: user.data.personalWorkspaceId, userId: user.data.id });
  assert.equal(seat.data.role, 'Owner');
  assert.equal(seat.data.workspaceName, 'Personal');
});

test('POST /continue maps an existing email to its existing account, building no new workspace', async () => {
  const created = await findOrCreateUser({ email: 'user@example.com' });
  const existing = await ensurePersonalWorkspace({
    userId: created.data.id,
    email: 'user@example.com',
    personalWorkspaceId: null
  });

  const nonce = await makeNonce('user@example.com');
  const app = setupApp();
  const res = await postContinue(app, 'a'.repeat(32), { nonce });
  assert.equal(res.status, 303);

  const session = sessionFromResponse(res);
  assert.equal(session.publicId, created.data.publicId, 'a returning email must resolve to its existing public id');
  const user = await getUser({ id: created.data.id });
  assert.equal(user.data.personalWorkspaceId, existing.data.workspaceId, 'a returning user keeps their own workspace');
});

test('POST /continue claims pending invitations for the signed-in email into a collaborator seat', async () => {
  const inviter = await findOrCreateUser({ email: 'inviter@example.com' });
  await createWorkspace({ name: 'Acme Corp', ownerId: inviter.data.id, workspaceId: 2002 });
  await createInvitation({
    workspaceId: 2002,
    email: 'user@example.com',
    role: 'User',
    workspaceName: 'Acme Corp'
  });

  const nonce = await makeNonce('user@example.com');
  const app = setupApp();
  const res = await postContinue(app, 'a'.repeat(32), { nonce });
  assert.equal(res.status, 303);

  const session = sessionFromResponse(res);
  const signedIn = await getUserByPublicId({ publicId: session.publicId });
  const seat = await getCollaborator({ workspaceId: 2002, userId: signedIn.data.id });
  assert.equal(seat.data.role, 'User');
  assert.equal(seat.data.workspaceName, 'Acme Corp');

  const invitations = await listInvitationsByEmail({ email: 'user@example.com' });
  assert.deepEqual(invitations.data, [], 'the claimed invitation should be deleted');
});

test('POST /continue makes the newest joined workspace active and lands on /workspaces', async () => {
  const inviter = await findOrCreateUser({ email: 'inviter@example.com' });
  await createWorkspace({ name: 'Older', ownerId: inviter.data.id, workspaceId: 2003 });
  await createWorkspace({ name: 'Acme Corp', ownerId: inviter.data.id, workspaceId: 2002 });
  await createInvitation({ workspaceId: 2003, email: 'user@example.com', role: 'User', workspaceName: 'Older' });
  await createInvitation({ workspaceId: 2002, email: 'user@example.com', role: 'User', workspaceName: 'Acme Corp' });

  const nonce = await makeNonce('user@example.com');
  const res = await postContinue(setupApp(), 'a'.repeat(32), { nonce });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/workspaces');
  assert.equal(sessionFromResponse(res).activeWorkspaceId, 2002);
});

test('POST /continue without an invite keeps the personal workspace active', async () => {
  const nonce = await makeNonce('user@example.com');
  const res = await postContinue(setupApp(), 'a'.repeat(32), { nonce });
  assert.equal(res.headers.get('location'), '/');
  assert.equal(sessionFromResponse(res).activeWorkspaceId, undefined);
});

test('POST /continue still signs the user in when the invitations cannot be read', async (t) => {
  const logged = t.mock.method(consola, 'error', () => {});
  const nonce = await makeNonce('user@example.com');
  const res = await withoutTable('invitations', () => postContinue(setupApp(), 'a'.repeat(32), { nonce }));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
  assert.equal(typeof sessionFromResponse(res).publicId, 'string');
  assert.ok(logged.mock.calls.some((call) => String(call.arguments[0]).startsWith('claimInvitationsForUser')));
});

test('POST /continue reports an error when the sign-in link is invalid', async () => {
  const app = setupApp();
  const res = await postContinue(app, 'a'.repeat(32), { nonce: 'not-a-real-nonce' });
  assert.equal(res.status, 401);
  assert.match(await res.text(), /sign-in link is invalid or has expired/);
});

test('POST /continue rejects a replayed sign-in link: a nonce is single-use', async () => {
  const nonce = await makeNonce('user@example.com');
  const app = setupApp();
  const first = await postContinue(app, 'a'.repeat(32), { nonce });
  assert.equal(first.status, 303);

  const second = await postContinue(app, 'b'.repeat(32), { nonce });
  assert.equal(second.status, 401);
});

test('POST /continue goes back to the page that asked for sign-in', async () => {
  const { Hono: App } = await import('hono');
  const { setReturnToCookie } = await import('../auth/session.js');
  const setter = new App();
  setter.get('/', (c) => {
    setReturnToCookie(c, '/activate?code=BCDF-GHJK');
    return c.text('ok');
  });
  const cookie = (await setter.request('/')).headers.getSetCookie()[0].split(';')[0];
  const nonce = await makeNonce('user@example.com');
  const res = await postContinue(
    setupApp(),
    'a'.repeat(32),
    { nonce },
    { cookie: `csrf_id=${'a'.repeat(32)}; ${cookie}` }
  );
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/activate?code=BCDF-GHJK');
  assert.ok(res.headers.getSetCookie().some((c) => c.startsWith('return_to=;')));
});

test('POST /continue ignores a forged return path', async () => {
  const nonce = await makeNonce('user@example.com');
  const forged = `${Date.now() + 60_000}.${Buffer.from('//evil.example').toString('base64url')}.bad`;
  const res = await postContinue(
    setupApp(),
    'a'.repeat(32),
    { nonce },
    { cookie: `csrf_id=${'a'.repeat(32)}; return_to=${forged}` }
  );
  assert.equal(res.headers.get('location'), '/');
});

const makeInvite = async () => {
  const ownerId = (await findOrCreateUser({ email: 'owner@example.com' })).data.id;
  const { workspaceId } = (await createWorkspace({ name: 'Corelens', ownerId })).data;
  await createInvitation({ workspaceId, email: 'pat@example.com', role: 'User', workspaceName: 'Corelens' });
  return workspaceId;
};

const sendInviteLink = async (workspaceId) => {
  const { token, expires, nonce } = createNonce('pat@example.com');
  await recordSigninCode({ token, email: 'pat@example.com', expires });
  await replaceInvitationLink({
    workspaceId,
    email: 'pat@example.com',
    token,
    expires,
    invitedByEmail: 'sam@example.com'
  });
  return nonce;
};

const EXPIRED_INVITE_HEADING = /This invite link expired/;

test('GET /continue names the workspace and the inviter of a live invite link', async () => {
  const nonce = await sendInviteLink(await makeInvite());
  const html = await (await setupApp().request(`/continue?nonce=${nonce}`)).text();
  assert.match(html, /<h2>Join Corelens<\/h2>/);
  assert.match(html, /sam@example\.com invited you to Corelens\./);
  assert.match(html, new RegExp(`name="nonce" value="${nonce}"`));
});

test('GET /continue explains an expired invite link: the invite still waits', async (t) => {
  const workspaceId = await makeInvite();
  const tenMinutesAgo = Date.now() - 10 * 60_000;
  const clock = t.mock.method(Date, 'now', () => tenMinutesAgo);
  const nonce = await sendInviteLink(workspaceId);
  clock.mock.restore();
  const res = await setupApp().request(`/continue?nonce=${nonce}`);
  assert.equal(res.status, 200);
  const html = (await res.text()).replace(/\s+/g, ' ');
  assert.match(html, EXPIRED_INVITE_HEADING);
  assert.match(html, /sam@example\.com invited you to Corelens\. The invite still waits\./);
  assert.match(html, /Sign in with the address this link was sent to, and you join Corelens\./);
  assert.match(html, /href="\/signin"[^>]*>Sign in</);
  assert.doesNotMatch(html, /action="\/continue"/);
});

test('GET /continue explains a link that a newer one replaced', async () => {
  const workspaceId = await makeInvite();
  const oldNonce = await sendInviteLink(workspaceId);
  await sendInviteLink(workspaceId);
  const html = await (await setupApp().request(`/continue?nonce=${oldNonce}`)).text();
  assert.match(html, EXPIRED_INVITE_HEADING);
  assert.doesNotMatch(html, /action="\/continue"/);
});

test('GET /continue does not trust an invite link whose signature is for another address', async () => {
  const workspaceId = await makeInvite();
  const { token, expires, nonce } = createNonce('mallory@example.com');
  await replaceInvitationLink({
    workspaceId,
    email: 'pat@example.com',
    token,
    expires,
    invitedByEmail: 'sam@example.com'
  });
  const html = await (await setupApp().request(`/continue?nonce=${nonce}`)).text();
  assert.doesNotMatch(html, /Corelens/);
});

test('GET /continue with the link of a deleted invite is a plain sign-in', async () => {
  const workspaceId = await makeInvite();
  const nonce = await sendInviteLink(workspaceId);
  await deleteInvitation({ workspaceId, email: 'pat@example.com' });
  const html = await (await setupApp().request(`/continue?nonce=${nonce}`)).text();
  assert.match(html, /Almost there/);
  assert.doesNotMatch(html, /Corelens/);
});

const openSignedInAs = async (email, nonce) => {
  const user = (await findOrCreateUser({ email })).data;
  const res = await setupApp().request(`/continue?nonce=${nonce}`, {
    headers: { cookie: `session=${makeSessionCookie(user.publicId)}` }
  });
  return { user, res };
};

const sendExpiredInviteLink = async (t, workspaceId) => {
  const tenMinutesAgo = Date.now() - 10 * 60_000;
  const clock = t.mock.method(Date, 'now', () => tenMinutesAgo);
  const nonce = await sendInviteLink(workspaceId);
  clock.mock.restore();
  return nonce;
};

const sendReplacedInviteLink = async (_t, workspaceId) => {
  const nonce = await sendInviteLink(workspaceId);
  await sendInviteLink(workspaceId);
  return nonce;
};

for (const [name, sendDeadLink] of [
  ['expired', sendExpiredInviteLink],
  ['replaced', sendReplacedInviteLink]
]) {
  test(`GET /continue joins a signed-in invitee who opens an invite link that is ${name}`, async (t) => {
    const workspaceId = await makeInvite();
    const nonce = await sendDeadLink(t, workspaceId);
    const { user, res } = await openSignedInAs('pat@example.com', nonce);
    assert.equal(res.status, 303);
    assert.equal(res.headers.get('location'), '/workspaces');
    assert.equal(sessionFromResponse(res).activeWorkspaceId, workspaceId);
    assert.equal((await getCollaborator({ workspaceId, userId: user.id })).data.role, 'User');
    assert.deepEqual((await listInvitationsByEmail({ email: 'pat@example.com' })).data, []);
  });
}

test('GET /continue with an expired invite link for another account joins nothing', async (t) => {
  const workspaceId = await makeInvite();
  const nonce = await sendExpiredInviteLink(t, workspaceId);
  const { user, res } = await openSignedInAs('other@example.com', nonce);
  assert.equal(res.headers.get('location'), '/');
  assert.equal((await getCollaborator({ workspaceId, userId: user.id })).data, null);
  assert.equal((await listInvitationsByEmail({ email: 'pat@example.com' })).data.length, 1);
});
