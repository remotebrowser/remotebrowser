import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { createSessionCookie } = await import('../../auth/session.js');
const { sign } = await import('../../auth/signing.js');
const { routes, wellKnown } = await import('./index.js');
const { routes: registerRoutes } = await import('../mcp-clients/register.js');
const { authenticateMcpToken } = await import('../../middleware/apikey.js');
const { listCliSessionsByUser } = await import('../../models/cli.js');
const { findOrCreateUser } = await import('../../models/users.js');
const { ensurePersonalWorkspace } = await import('../../models/workspaces.js');
const { fetcher } = await import('./client.js');

const CLIENT_ID = 'https://client.example/oauth/metadata.json';
const CLIENT_METADATA = {
  client_id: CLIENT_ID,
  client_name: 'Claude Code',
  client_uri: 'https://client.example',
  redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none'
};
const REDIRECT_URI = 'http://localhost:52651/callback';
const VERIFIER = 'v'.repeat(64);
const CHALLENGE = crypto.createHash('sha256').update(VERIFIER).digest('base64url');

let fetched;

test.beforeEach(() => {
  fetched = [];
  mock.method(fetcher, 'text', async (url) => {
    fetched.push(url);
    if (url !== CLIENT_ID) throw new Error('status 404');
    return JSON.stringify(CLIENT_METADATA);
  });
});

test.afterEach(async () => {
  mock.restoreAll();
});

const setupApp = () => {
  const app = new Hono();
  app.route('/oauth', routes);
  app.route('/mcp-clients', registerRoutes);
  app.route('/.well-known', wellKnown);
  return app;
};

const CSRF_ID = 'a'.repeat(32);
const csrfToken = () => {
  const expires = Date.now() + 15 * 60 * 1000;
  return `${expires}.${sign(`csrf.${CSRF_ID}.${expires}`)}`;
};

const makeUser = async (email = 'user@example.com') => {
  const created = await findOrCreateUser({ email });
  const workspace = await ensurePersonalWorkspace({ userId: created.data.id, email, personalWorkspaceId: null });
  return { userId: created.data.id, publicId: created.data.publicId, email, workspaceId: workspace.data.workspaceId };
};

const cookieFor = (user) =>
  `session=${createSessionCookie({ publicId: user.publicId, email: user.email, issuedAt: Date.now() })}; csrf_id=${CSRF_ID}`;

const authorizeUrl = (overrides = {}) => {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    state: 'state-123',
    resource: 'http://localhost/mcp',
    ...overrides
  });
  for (const [key, value] of Object.entries(overrides)) if (value === undefined) params.delete(key);
  return `/oauth/authorize?${params}`;
};

const startLogin = async (overrides) => {
  const res = await setupApp().request(authorizeUrl(overrides));
  assert.equal(res.status, 303);
  return res.headers.get('location');
};

const decide = (path, user, fields) =>
  setupApp().request(path, {
    method: 'POST',
    headers: { 'cookie': cookieFor(user), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf: csrfToken(), ...fields }).toString()
  });

const approve = async (user) => {
  const consent = await startLogin();
  const res = await decide(consent, user, { decision: 'approve', workspace: String(user.workspaceId) });
  assert.equal(res.status, 302);
  return new URL(res.headers.get('location'));
};

const exchange = (fields) =>
  setupApp().request('/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT_URI,
      code_verifier: VERIFIER,
      resource: 'http://localhost/mcp',
      ...fields
    }).toString()
  });

test('the protected resource metadata names this server as the authorization server', async () => {
  const res = await setupApp().request('/.well-known/oauth-protected-resource/mcp');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), {
    resource: 'http://localhost/mcp',
    authorization_servers: ['http://localhost'],
    bearer_methods_supported: ['header']
  });
});

test('the authorization server metadata offers client ID metadata documents, registration and PKCE', async () => {
  const res = await setupApp().request('/.well-known/oauth-authorization-server');
  assert.equal(res.status, 200);
  const metadata = await res.json();
  assert.equal(metadata.issuer, 'http://localhost');
  assert.equal(metadata.authorization_endpoint, 'http://localhost/oauth/authorize');
  assert.equal(metadata.token_endpoint, 'http://localhost/oauth/token');
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  assert.equal(metadata.registration_endpoint, 'http://localhost/mcp-clients/register');
});

test('GET /oauth/authorize sends the user to a short consent page', async () => {
  const consent = await startLogin();
  assert.match(consent, /^\/oauth\/authorize\/[A-Za-z0-9_-]{20,}$/);
  assert.deepEqual(fetched, [CLIENT_ID]);
});

test('GET /oauth/authorize refuses a client ID that is not an https URL, without a redirect', async () => {
  const res = await setupApp().request(authorizeUrl({ client_id: 'claude-code' }));
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('location'), null);
  assert.deepEqual(fetched, []);
});

test('GET /oauth/authorize refuses a redirect URI the client did not list, without a redirect', async () => {
  const res = await setupApp().request(authorizeUrl({ redirect_uri: 'https://attacker.example/callback' }));
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('location'), null);
});

test('GET /oauth/authorize accepts any port on a listed loopback redirect URI', async () => {
  await startLogin({ redirect_uri: 'http://127.0.0.1:61000/callback' });
});

test('GET /oauth/authorize refuses a client whose metadata names another client ID', async () => {
  mock.restoreAll();
  mock.method(fetcher, 'text', async () => JSON.stringify({ ...CLIENT_METADATA, client_id: 'https://other.example/' }));
  const res = await setupApp().request(authorizeUrl());
  assert.equal(res.status, 400);
});

test('GET /oauth/authorize sends an error back to the client when PKCE is missing', async () => {
  const res = await setupApp().request(authorizeUrl({ code_challenge: undefined }));
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get('location'));
  assert.equal(location.origin + location.pathname, REDIRECT_URI);
  assert.equal(location.searchParams.get('error'), 'invalid_request');
  assert.equal(location.searchParams.get('state'), 'state-123');
});

test('GET /oauth/authorize refuses a resource other than this MCP server', async () => {
  const res = await setupApp().request(authorizeUrl({ resource: 'https://other.example/mcp' }));
  assert.equal(res.status, 302);
  assert.equal(new URL(res.headers.get('location')).searchParams.get('error'), 'invalid_target');
});

test('the consent page sends a signed-out visitor to sign in, and back', async () => {
  const consent = await startLogin();
  const res = await setupApp().request(consent);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/signin');
  assert.ok(res.headers.getSetCookie().some((cookie) => cookie.startsWith('return_to=')));
});

test('the consent page shows the client and where it sends the user back', async () => {
  const user = await makeUser();
  const consent = await startLogin();
  const res = await setupApp().request(consent, { headers: { cookie: cookieFor(user) } });
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Claude Code/);
  assert.match(body, /client\.example/);
  assert.match(body, /localhost:52651/);
  assert.match(body, /user@example\.com/);
});

test('denying sends access_denied back to the client', async () => {
  const user = await makeUser();
  const consent = await startLogin();
  const res = await decide(consent, user, { decision: 'deny' });
  assert.equal(res.status, 302);
  const location = new URL(res.headers.get('location'));
  assert.equal(location.searchParams.get('error'), 'access_denied');
  assert.equal(location.searchParams.get('state'), 'state-123');
});

test('a decision without a valid CSRF token is refused', async () => {
  const user = await makeUser();
  const consent = await startLogin();
  const res = await decide(consent, user, { decision: 'approve', workspace: String(user.workspaceId), csrf: 'bad' });
  assert.equal(res.status, 403);
});

test('approving and exchanging the code gives a token that acts for the user in the chosen workspace', async () => {
  const user = await makeUser();
  const callback = await approve(user);
  assert.equal(callback.origin + callback.pathname, REDIRECT_URI);
  assert.equal(callback.searchParams.get('state'), 'state-123');
  const res = await exchange({ code: callback.searchParams.get('code') });
  assert.equal(res.status, 200);
  const token = await res.json();
  assert.match(token.access_token, /^rb-cli-v1-/);
  assert.equal(token.token_type, 'Bearer');
  assert.equal(token.expires_in, 30 * 24 * 60 * 60);
  const authenticated = await authenticateMcpToken(`Bearer ${token.access_token}`);
  assert.equal(authenticated.data.user.id, user.userId);
  assert.equal(authenticated.data.workspace.id, user.workspaceId);
  const sessions = await listCliSessionsByUser({ workspaceId: user.workspaceId, userId: user.userId });
  assert.equal(sessions.data.length, 1);
  assert.equal(sessions.data[0].kind, 'mcp');
  assert.equal(sessions.data[0].name, 'Claude Code');
});

test('a wrong code verifier gets invalid_grant and spends the code', async () => {
  const user = await makeUser();
  const code = (await approve(user)).searchParams.get('code');
  const wrong = await exchange({ code, code_verifier: 'w'.repeat(64) });
  assert.equal(wrong.status, 400);
  assert.equal((await wrong.json()).error, 'invalid_grant');
  const retry = await exchange({ code });
  assert.equal(retry.status, 400);
  assert.equal((await retry.json()).error, 'invalid_grant');
});

test('a code works only once', async () => {
  const user = await makeUser();
  const code = (await approve(user)).searchParams.get('code');
  assert.equal((await exchange({ code })).status, 200);
  const again = await exchange({ code });
  assert.equal(again.status, 400);
  assert.equal((await again.json()).error, 'invalid_grant');
});

test('a code works only for the client and redirect URI it was issued to', async () => {
  const user = await makeUser();
  const first = (await approve(user)).searchParams.get('code');
  assert.equal((await exchange({ code: first, client_id: 'https://other.example/' })).status, 400);
  const second = (await approve(user)).searchParams.get('code');
  assert.equal((await exchange({ code: second, redirect_uri: 'http://localhost:1/callback' })).status, 400);
});

test('an unknown grant type gets unsupported_grant_type', async () => {
  const res = await exchange({ grant_type: 'password', code: 'x' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'unsupported_grant_type');
});

const GEMINI_REDIRECT_URI = 'https://gemini.example/oauth/callback';

const register = (body) =>
  setupApp().request('/mcp-clients/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });

test('a client that registers can log in and gets a token that acts for the user', async () => {
  const registered = await register({
    client_name: 'Gemini',
    redirect_uris: [GEMINI_REDIRECT_URI],
    grant_types: ['authorization_code'],
    token_endpoint_auth_method: 'client_secret_post'
  });
  assert.equal(registered.status, 201);
  const client = await registered.json();
  assert.match(client.client_id, /^rbc_/);
  assert.equal(client.token_endpoint_auth_method, 'none');
  assert.deepEqual(client.redirect_uris, [GEMINI_REDIRECT_URI]);
  const user = await makeUser('gemini-user@example.com');
  const login = { client_id: client.client_id, redirect_uri: GEMINI_REDIRECT_URI };
  const consent = await startLogin(login);
  const decision = await decide(consent, user, { decision: 'approve', workspace: String(user.workspaceId) });
  assert.equal(decision.status, 302);
  const callback = new URL(decision.headers.get('location'));
  assert.equal(callback.origin + callback.pathname, GEMINI_REDIRECT_URI);
  const res = await exchange({ ...login, code: callback.searchParams.get('code') });
  assert.equal(res.status, 200);
  const token = await res.json();
  const authenticated = await authenticateMcpToken(`Bearer ${token.access_token}`);
  assert.equal(authenticated.data.user.id, user.userId);
  const sessions = await listCliSessionsByUser({ workspaceId: user.workspaceId, userId: user.userId });
  assert.equal(sessions.data[0].name, 'Gemini');
  assert.deepEqual(fetched, []);
});

test('the consent page calls a registered client without a name an unnamed client', async () => {
  const client = await (await register({ redirect_uris: [GEMINI_REDIRECT_URI] })).json();
  const user = await makeUser('unnamed-client@example.com');
  const consent = await startLogin({ client_id: client.client_id, redirect_uri: GEMINI_REDIRECT_URI });
  const res = await setupApp().request(consent, { headers: { cookie: cookieFor(user) } });
  const body = await res.text();
  assert.match(body, /Connect Unnamed client\?/);
  assert.match(body, /Registered on this server/);
});

test('a registered client cannot use a redirect URI it did not register', async () => {
  const client = await (await register({ redirect_uris: [GEMINI_REDIRECT_URI] })).json();
  const res = await setupApp().request(
    authorizeUrl({ client_id: client.client_id, redirect_uri: 'https://evil.example/callback' })
  );
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('location'), null);
});

test('GET /oauth/authorize refuses a registered client ID the server never issued', async () => {
  const res = await setupApp().request(authorizeUrl({ client_id: 'rbc_neverissued' }));
  assert.equal(res.status, 400);
  assert.equal(res.headers.get('location'), null);
});

test('registering without redirect URIs gets invalid_redirect_uri', async () => {
  const res = await register({ client_name: 'Gemini' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_redirect_uri');
});

test('registering a plain http redirect URI that is not loopback gets invalid_redirect_uri', async () => {
  const res = await register({ redirect_uris: ['http://gemini.example/callback'] });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_redirect_uri');
});

test('registering with a body that is not JSON gets invalid_client_metadata', async () => {
  const res = await setupApp().request('/mcp-clients/register', { method: 'POST', body: 'nope' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_client_metadata');
});
