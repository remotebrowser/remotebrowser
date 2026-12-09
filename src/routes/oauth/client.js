import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';
import { consola } from 'consola/basic';
import { config } from '../../config.js';

const FETCH_TIMEOUT_MS = 5000;
const MAX_BYTES = 5 * 1024;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// Anyone can make us fetch a client ID, so never reach internal networks or cloud metadata.
const BLOCKED_V4 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
]) {
  BLOCKED_V4.addSubnet(net, prefix, 'ipv4');
}
// IPv4-mapped, NAT64, and 6to4 addresses can wrap a private IPv4 address.
// Kept apart from BLOCKED_V4, since a BlockList also matches IPv4 against ::ffff:0:0/96.
const BLOCKED_V6 = new BlockList();
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::ffff:0:0', 96],
  ['64:ff9b::', 96],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8]
]) {
  BLOCKED_V6.addSubnet(net, prefix, 'ipv6');
}

const isPublicAddress = (address) => {
  const family = isIP(address);
  if (family === 4) return !BLOCKED_V4.check(address, 'ipv4');
  return family === 6 && !BLOCKED_V6.check(address, 'ipv6');
};

// The socket connects to the address checked here, so DNS rebinding cannot slip past it.
const publicOnlyLookup =
  (resolve = dns.lookup) =>
  (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address))) {
        return callback(Object.assign(new Error(`${hostname} is not a public address`), { code: 'EBLOCKED' }));
      }
      if (options.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };

const fetchText = (clientId, { lookup = publicOnlyLookup(), isProduction = config.isProduction } = {}) =>
  new Promise((resolve, reject) => {
    const url = new URL(clientId);
    const loopback = !isProduction && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
    const client = url.protocol === 'http:' ? http : https;
    const req = client.get(url, { headers: { accept: 'application/json' }, lookup: loopback ? undefined : lookup });
    // The socket timeout only covers idle time; a slow trickle needs a total limit.
    const timer = setTimeout(() => req.destroy(new Error('timed out')), FETCH_TIMEOUT_MS);
    const fail = (err) => {
      clearTimeout(timer);
      reject(err);
    };
    req.on('error', fail);
    req.on('response', (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        req.destroy();
        return fail(new Error(`status ${res.statusCode}`));
      }
      let size = 0;
      const chunks = [];
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) return req.destroy(new Error('too large'));
        chunks.push(chunk);
      });
      res.on('end', () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
      res.on('error', fail);
    });
  });

// Tests replace this, so no request leaves the machine.
const fetcher = { text: fetchText };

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
const UNREADABLE = 'Unable to read the client metadata.';

// One message for every failure, so the caller cannot learn which internal URLs answer.
const unreadable = (clientId, reason) => {
  consola.warn('AUTH could not read MCP client metadata', {
    'event.domain': 'auth',
    'oauth.client_id': clientId,
    'error.type': String(reason)
  });
  return { error: UNREADABLE };
};

const fetchClientMetadata = async (clientId) => {
  if (!isFetchableClientId(clientId)) return { error: 'The client ID must be an https URL.' };
  let text;
  try {
    text = await fetcher.text(clientId);
  } catch (e) {
    return unreadable(clientId, e.message);
  }
  let metadata;
  try {
    metadata = JSON.parse(text);
  } catch {
    return unreadable(clientId, 'not JSON');
  }
  if (metadata?.client_id !== clientId) return unreadable(clientId, 'names another client ID');
  if (!Array.isArray(metadata.redirect_uris) || !metadata.redirect_uris.every((uri) => typeof uri === 'string')) {
    return unreadable(clientId, 'no redirect URIs');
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

export {
  fetchClientMetadata,
  fetchText,
  fetcher,
  isFetchableClientId,
  isPublicAddress,
  publicOnlyLookup,
  redirectUriAllowed
};
