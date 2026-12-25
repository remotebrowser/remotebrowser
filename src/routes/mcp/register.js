import { Hono } from 'hono';
import { createRegisteredClientId } from './registered-client.js';

export const routes = new Hono();

const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME_LENGTH = 100;
const DEFAULT_CLIENT_NAME = 'Unknown MCP client';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const isAllowedRedirectUri = (value) => {
  if (typeof value !== 'string') return false;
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
      clientName:
        (typeof clientName === 'string' && clientName.trim().slice(0, MAX_CLIENT_NAME_LENGTH)) || DEFAULT_CLIENT_NAME,
      redirectUris: [...new Set(redirectUris)]
    }
  };
};

// Dynamic Client Registration (RFC 7591), for clients that cannot publish a client metadata document.
routes.post('/', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = parseRegistration(body);
  if (parsed.error) return c.json({ error: parsed.error, error_description: parsed.description }, 400);
  const { clientName, redirectUris } = parsed.data;
  const created = createRegisteredClientId({ clientName, redirectUris });
  if (created.error) return c.json({ error: 'invalid_client_metadata', error_description: created.error }, 400);
  return c.json(
    {
      client_id: created.data,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    },
    201
  );
});
