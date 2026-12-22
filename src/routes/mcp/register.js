import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { createRegisteredMcpClient } from '../../models/registered-mcp-clients.js';

export const routes = new Hono();

const MAX_REDIRECT_URIS = 10;
const MAX_REDIRECT_URI_LENGTH = 2048;
const MAX_CLIENT_NAME_LENGTH = 100;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const isAllowedRedirectUri = (value) => {
  if (typeof value !== 'string' || value.length > MAX_REDIRECT_URI_LENGTH) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (url.protocol === 'https:') return true;
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
};

const parseRegistration = (body) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'invalid_client_metadata', description: 'The request body must be a JSON object.' };
  }
  const { redirect_uris: redirectUris, client_name: clientName, grant_types: grantTypes } = body;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0 || redirectUris.length > MAX_REDIRECT_URIS) {
    return { error: 'invalid_redirect_uri', description: `Send 1 to ${MAX_REDIRECT_URIS} redirect_uris.` };
  }
  if (!redirectUris.every(isAllowedRedirectUri)) {
    return {
      error: 'invalid_redirect_uri',
      description: 'Each redirect URI must be an https URL with no fragment, or an http loopback URL.'
    };
  }
  if (Array.isArray(grantTypes) && !grantTypes.includes('authorization_code')) {
    return { error: 'invalid_client_metadata', description: 'Only the authorization_code grant is supported.' };
  }
  return {
    data: {
      clientName: typeof clientName === 'string' ? clientName.trim().slice(0, MAX_CLIENT_NAME_LENGTH) || null : null,
      redirectUris: [...new Set(redirectUris)]
    }
  };
};

// Dynamic Client Registration (RFC 7591), for clients that cannot publish a client metadata document.
routes.post('/register', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = parseRegistration(body);
  if (parsed.error) return c.json({ error: parsed.error, error_description: parsed.description }, 400);
  const created = await createRegisteredMcpClient(parsed.data);
  if (created.error) {
    consola.error('AUTH could not register an MCP client', {
      'event.domain': 'auth',
      'error.type': String(created.error)
    });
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
