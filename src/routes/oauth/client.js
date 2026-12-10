import { config } from '../../config.js';

const FETCH_TIMEOUT_MS = 5000;
const MAX_BYTES = 5 * 1024;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const isFetchableClientId = (clientId, { isProduction = config.isProduction } = {}) => {
  let url;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash || url.pathname === '/') return false;
  if (!isProduction && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)) return true;
  if (url.protocol !== 'https:' || !url.hostname.includes('.')) return false;
  if (/^[\d.]+$/.test(url.hostname) || url.hostname.startsWith('[')) return false;
  return true;
};

/**
 * @param {string} clientId
 * @returns {Promise<{data?: {clientName: string | null, redirectUris: string[]}, error?: string}>}
 */
const fetchClientMetadata = async (clientId) => {
  if (!isFetchableClientId(clientId)) return { error: 'The client ID must be an https URL.' };
  let res;
  try {
    res = await fetch(clientId, {
      redirect: 'error',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });
  } catch {
    return { error: 'Unable to read the client metadata.' };
  }
  if (!res.ok) return { error: 'Unable to read the client metadata.' };
  const text = await res.text();
  if (text.length > MAX_BYTES) return { error: 'The client metadata is too large.' };
  let metadata;
  try {
    metadata = JSON.parse(text);
  } catch {
    return { error: 'The client metadata is not JSON.' };
  }
  if (metadata?.client_id !== clientId) return { error: 'The client metadata names another client ID.' };
  if (!Array.isArray(metadata.redirect_uris) || !metadata.redirect_uris.every((uri) => typeof uri === 'string')) {
    return { error: 'The client metadata lists no redirect URIs.' };
  }
  return {
    data: {
      clientName: typeof metadata.client_name === 'string' ? metadata.client_name.trim().slice(0, 100) || null : null,
      redirectUris: metadata.redirect_uris
    }
  };
};

// A native client listens on a port it picks at login, so a loopback URI
// matches any port (RFC 8252, section 7.3). Everything else must match exactly.
const redirectUriAllowed = (redirectUri, registered) => {
  let given;
  try {
    given = new URL(redirectUri);
  } catch {
    return false;
  }
  return registered.some((uri) => {
    if (uri === redirectUri) return true;
    let listed;
    try {
      listed = new URL(uri);
    } catch {
      return false;
    }
    return (
      given.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(given.hostname) &&
      listed.protocol === 'http:' &&
      listed.hostname === given.hostname &&
      listed.pathname === given.pathname &&
      listed.search === given.search
    );
  });
};

export { fetchClientMetadata, isFetchableClientId, redirectUriAllowed };
