import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../../render.js';
import { absoluteOrigin } from '../../origin.js';
import { renderErrorPage } from '../../error-page.js';
import { createCsrfToken, verifyCsrfToken } from '../../auth/csrf.js';
import { setReturnToCookie } from '../../auth/session.js';
import { currentUser, redirectToSignin, requireUser } from '../../middleware/auth.js';
import { CLI_SESSION_DAYS } from '../../models/cli.js';
import {
  createOauthRequest,
  findPendingOauthRequest,
  decideOauthRequest,
  redeemOauthCode
} from '../../models/oauth.js';
import { formString } from '../../form.js';
import { loadWorkspaces } from '../activate.js';
import { formatRelativeTime } from '../apikeys/index.js';
import { createOauthClient, findOauthClient, isRegisteredClientId } from '../../models/oauth-clients.js';
import { fetchClientMetadata, redirectUriAllowed } from './client.js';
import { parseRegistration } from './register.js';

export const routes = new Hono();
export const wellKnown = new Hono();

const resourceUrl = (c) => `${absoluteOrigin(c)}/mcp`;

const logError = (message, error) => consola.error(message, { 'event.domain': 'auth', 'error.type': String(error) });

wellKnown.get('/oauth-protected-resource/mcp', (c) =>
  c.json({ resource: resourceUrl(c), authorization_servers: [absoluteOrigin(c)], bearer_methods_supported: ['header'] })
);

wellKnown.get('/oauth-authorization-server', (c) => {
  const origin = absoluteOrigin(c);
  return c.json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    client_id_metadata_document_supported: true
  });
});

// Until the redirect URI is known to be the client's, an error is shown here
// and never sent there (RFC 6749, section 4.1.2.1).
const refuse = (c, message) => renderErrorPage(c, 400, { title: 'This login cannot continue', message });

const sendBack = (c, redirectUri, params) => {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
  return c.redirect(url.toString(), 302);
};

// Dynamic Client Registration (RFC 7591), for clients that cannot publish a client metadata document.
routes.post('/register', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = parseRegistration(body);
  if (parsed.error) return c.json({ error: parsed.error, error_description: parsed.description }, 400);
  const created = await createOauthClient(parsed.data);
  if (created.error) {
    logError('AUTH could not register an MCP client', created.error);
    return c.json({ error: 'server_error', error_description: 'Please try again.' }, 503);
  }
  return c.json(
    {
      client_id: created.data.clientId,
      client_id_issued_at: Math.floor(created.data.createdTimestamp / 1000),
      client_name: created.data.clientName,
      redirect_uris: created.data.redirectUris,
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    },
    201
  );
});

const loadClient = async (clientId) => {
  if (!isRegisteredClientId(clientId)) return fetchClientMetadata(clientId);
  const found = await findOauthClient({ clientId });
  if (found.error) {
    logError('AUTH could not read a registered MCP client', found.error);
    return { error: 'Unable to read the client.' };
  }
  if (!found.data) return { error: 'This client is not registered.' };
  return { data: { clientName: found.data.clientName, redirectUris: found.data.redirectUris } };
};

const REGISTERED_CLIENT_HOST = 'Registered on this server';

const UNNAMED_CLIENT_NAME = 'Unnamed client';

const describeClientHost = (clientId) =>
  isRegisteredClientId(clientId) ? REGISTERED_CLIENT_HOST : new URL(clientId).host;

const describeClientName = ({ clientId, clientName }) =>
  clientName || (isRegisteredClientId(clientId) ? UNNAMED_CLIENT_NAME : null);

routes.get('/authorize', async (c) => {
  const query = c.req.query();
  const metadata = await loadClient(query.client_id ?? '');
  if (metadata.error) return refuse(c, metadata.error);
  if (!redirectUriAllowed(query.redirect_uri ?? '', metadata.data.redirectUris)) {
    return refuse(c, 'The client did not list this redirect URI.');
  }
  const back = (error, description) =>
    sendBack(c, query.redirect_uri, { error, error_description: description, state: query.state });
  if (query.response_type !== 'code') return back('unsupported_response_type', 'Only code is supported.');
  if (!query.code_challenge || query.code_challenge_method !== 'S256') {
    return back('invalid_request', 'PKCE with S256 is required.');
  }
  // A token for this server must not be usable at another one (RFC 8707).
  if (query.resource && query.resource !== resourceUrl(c)) {
    return back('invalid_target', 'This server issues tokens only for its own MCP endpoint.');
  }
  const created = await createOauthRequest({
    clientId: query.client_id,
    clientName: metadata.data.clientName,
    redirectUri: query.redirect_uri,
    state: query.state ?? null,
    codeChallenge: query.code_challenge
  });
  if (created.error) {
    logError('AUTH could not start an MCP login', created.error);
    return back('server_error', 'Please try again.');
  }
  return c.redirect(`/oauth/authorize/${created.data.requestKey}`, 303);
});

const REQUEST_PATH = '/authorize/:requestKey{[A-Za-z0-9_-]{43}}';

const requireUserAndReturn = async (c, next) => {
  if (!(await currentUser(c))) {
    setReturnToCookie(c, new URL(c.req.url).pathname);
    return redirectToSignin(c);
  }
  return requireUser(c, next);
};

const EXPIRED = {
  title: 'Login expired',
  message: 'This login has expired or was already used. Connect again from your client.'
};

const loadRequest = async (c) => {
  const found = await findPendingOauthRequest({ requestKey: c.req.param('requestKey') });
  if (found.error) logError('AUTH could not read an MCP login', found.error);
  return found;
};

const renderConsent = async (c, request, { status = 200, error = null } = {}) => {
  const user = c.get('user');
  const workspaces = await loadWorkspaces(user);
  if (workspaces.error) {
    logError('AUTH could not list workspaces', workspaces.error);
    return renderErrorPage(c, 500, { message: 'Unable to load your workspaces. Please try again.' });
  }
  const activeId = user.activeWorkspaceId || user.personalWorkspaceId;
  const redirect = new URL(request.redirectUri);
  c.set('formActionTarget', redirect.origin);
  return c.html(
    eta.render('oauth/consent', {
      error,
      csrfToken: createCsrfToken(c),
      days: CLI_SESSION_DAYS,
      email: user.email,
      clientName: describeClientName(request),
      clientHost: describeClientHost(request.clientId),
      redirectHost: redirect.host,
      requestedAt: new Date(request.createdTimestamp).toISOString(),
      requestedAgo: formatRelativeTime(request.createdTimestamp - Date.now()),
      workspaces: workspaces.data,
      selectedWorkspaceId: workspaces.data.some((workspace) => workspace.id === activeId)
        ? activeId
        : user.personalWorkspaceId
    }),
    status
  );
};

routes.get(REQUEST_PATH, requireUserAndReturn, async (c) => {
  const found = await loadRequest(c);
  if (found.error) return renderErrorPage(c, 500);
  if (!found.data) return renderErrorPage(c, 404, EXPIRED);
  return renderConsent(c, found.data);
});

routes.post(REQUEST_PATH, requireUser, async (c) => {
  const body = await c.req.parseBody();
  const user = c.get('user');
  const found = await loadRequest(c);
  if (found.error) return renderErrorPage(c, 500);
  if (!found.data) return renderErrorPage(c, 404, EXPIRED);
  if (!verifyCsrfToken(c, body.csrf)) {
    return renderConsent(c, found.data, { status: 403, error: 'Your session expired. Please try again.' });
  }
  const approve = formString(body.decision) === 'approve';
  let workspaceId = null;
  if (approve) {
    const workspaces = await loadWorkspaces(user);
    if (workspaces.error) {
      logError('AUTH could not list workspaces', workspaces.error);
      return renderConsent(c, found.data, { status: 503, error: 'Unable to load your workspaces. Please try again.' });
    }
    const chosen = workspaces.data.find((workspace) => workspace.id === Number(formString(body.workspace)));
    if (!chosen) return renderConsent(c, found.data, { status: 400, error: 'Choose a workspace.' });
    workspaceId = chosen.id;
  }
  const decided = await decideOauthRequest({
    requestKey: c.req.param('requestKey'),
    approve,
    userId: user.id,
    workspaceId
  });
  if (decided.error) {
    logError('AUTH could not decide an MCP login', decided.error);
    return renderConsent(c, found.data, { status: 503, error: 'Unable to save your choice. Please try again.' });
  }
  if (!decided.data) return renderErrorPage(c, 404, EXPIRED);
  consola.info(approve ? 'MCP login approved' : 'MCP login denied', {
    'event.domain': 'auth',
    'user.id': user.id,
    'oauth.client_id': decided.data.clientId,
    ...(approve ? { 'workspace.id': workspaceId } : {})
  });
  if (!approve) return sendBack(c, decided.data.redirectUri, { error: 'access_denied', state: decided.data.state });
  return sendBack(c, decided.data.redirectUri, { code: decided.data.code, state: decided.data.state });
});

const tokenError = (c, error, description) => c.json({ error, error_description: description }, 400);

routes.post('/token', async (c) => {
  const body = await c.req.parseBody();
  const field = (name) => formString(body[name]);
  if (field('grant_type') !== 'authorization_code') {
    return tokenError(c, 'unsupported_grant_type', 'Only authorization_code is supported.');
  }
  if (field('resource') && field('resource') !== resourceUrl(c)) {
    return tokenError(c, 'invalid_target', 'This server issues tokens only for its own MCP endpoint.');
  }
  const redeemed = await redeemOauthCode({
    code: field('code'),
    clientId: field('client_id'),
    redirectUri: field('redirect_uri'),
    codeVerifier: field('code_verifier'),
    ipAddress: c.get('ipAddress') ?? null,
    userAgent: c.req.header('user-agent') ?? null
  });
  if (redeemed.error) {
    logError('AUTH could not issue an MCP token', redeemed.error);
    return c.json({ error: 'server_error', error_description: 'Please try again.' }, 500);
  }
  if (!redeemed.data) return tokenError(c, 'invalid_grant', 'The code is wrong, expired, or already used.');
  return c.json({ access_token: redeemed.data.token, token_type: 'Bearer', expires_in: redeemed.data.expiresIn });
});
