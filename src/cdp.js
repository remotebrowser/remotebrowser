import { consola } from 'consola/basic';
import { WebSocket, WebSocketServer } from 'ws';
import { browserCdpUrl, browserExists } from './vms.js';
import { config } from './config.js';
import { getBrowserInstanceByPublicId } from './models/browsers.js';
import { useBrowserHandle as useHandleInDatabase } from './models/browser-handles.js';
import { getUser } from './models/users.js';
import { isWellFormedBrowserHandle } from './handle.js';
import { authenticateApiKey, loadKeyWorkspace } from './middleware/apikey.js';
import { readSessionCookieHeader } from './auth/session.js';
import { userForSession } from './middleware/auth.js';
import { activeWorkspaceFor } from './middleware/workspace.js';
import { onRecheckApiSessions } from './routes/api/sessions.js';

// Not a Hono route: a websocket upgrade needs the raw socket from the server's 'upgrade' event.

// The web app's CDP endpoint names a browser by its public id and needs the
// session cookie. The playground's worker uses it.
const SESSION_CDP_PATH_PATTERN = /^\/cdp\/([^/]+)$/;

// The REST API's CDP endpoint names a browser by its public id and needs a Bearer API key.
const API_CDP_PATH_PATTERN = /^\/api\/v1\/browsers\/([^/]+)\/cdp$/;

// A browser handle is the only credential on this path, for a client that cannot
// send a header. See src/handle.js.
const HANDLE_CDP_PATH_PATTERN = /^\/cdp\/handle\/([^/]+)$/;

// What the REST API promises when the browser cannot be reached: the upgrade is
// accepted, then closed with this code.
const UNREACHABLE_CLOSE_CODE = 4502;

// Closes an open session whose credential no longer works: an API key that was
// deleted or expired, a signed-out session, or a user who left the workspace.
// Like HTTP 401.
const REVOKED_CLOSE_CODE = 4401;

// A minute keeps revocation prompt without a database check on every message.
const SESSION_CHECK_INTERVAL = 60 * 1000;

// Cap frames at 32 MB: enough for base64 screenshots and large DOM/network payloads,
// while rejecting an oversized frame before ws buffers it whole (a client could otherwise OOM the process).
const CDP_MAX_PAYLOAD = 32 * 1024 * 1024;

// Both relay ends share the cap; ws closes the connection on a larger frame. No per-message
// compression since it would just be redone per hop.
const RELAY_SOCKET_OPTIONS = Object.freeze({ perMessageDeflate: false, maxPayload: CDP_MAX_PAYLOAD });

// Pause the feeding side once a peer's send buffer holds this much; otherwise a slow peer grows memory without bound.
const SEND_BUFFER_HIGH_WATER_MARK = 1024 * 1024;

// A dialing or idle CDP connection that stalls this long is treated as dead.
const CDP_TIMEOUT = 10000;

const GOING_AWAY_CLOSE_CODE = 1001;
const GOING_AWAY_REASON = 'Server restarting';
const GOING_AWAY_HANDSHAKE_TIMEOUT = 1000;

// Reserved codes that may not go in a close frame; forward those drops as codeless closes instead.
const UNSENDABLE_CLOSE_CODES = new Set([1005, 1006]);

/** Extracts the public browser id from a web app CDP upgrade URL. @param {string} requestUrl raw req.url, query string and all @returns {string | null} */
const sessionCdpBrowserId = (requestUrl) => {
  const [pathname] = String(requestUrl).split(/[?#]/, 1);
  const match = SESSION_CDP_PATH_PATTERN.exec(pathname);
  return match ? match[1] : null;
};

/** Extracts the public browser id from a REST API CDP upgrade URL. @param {string} requestUrl raw req.url @returns {string | null} */
const apiCdpBrowserId = (requestUrl) => {
  const [pathname] = String(requestUrl).split(/[?#]/, 1);
  const match = API_CDP_PATH_PATTERN.exec(pathname);
  return match ? match[1] : null;
};

/** Extracts the browser handle from a handle CDP upgrade URL. @param {string} requestUrl raw req.url @returns {string | null} */
const handleCdpHandle = (requestUrl) => {
  const [pathname] = String(requestUrl).split(/[?#]/, 1);
  const match = HANDLE_CDP_PATH_PATTERN.exec(pathname);
  return match ? match[1] : null;
};

// The API path's lookup: the key must be valid, and the browser must belong to its workspace.
const authorizeApiBrowser = async ({ authorization, publicId }) => {
  const authenticated = await authenticateApiKey(authorization);
  if (authenticated.error) return { error: authenticated.error };
  const browser = await getBrowserInstanceByPublicId({ workspaceId: authenticated.data.workspace.id, publicId });
  if (browser.error) return { error: browser.error };
  return { data: browser.data ? browser.data.internalBrowserId || null : null };
};

// The handle path's lookup: the person who made the handle must still belong to
// its workspace, and the browser must still be there. Run on every attempt, and
// again while a session is open, so leaving the workspace ends what the handle opened.
const authorizeHandleBrowser = async ({ userId, workspaceId, browserPublicId }) => {
  const user = await getUser({ id: userId });
  if (user.error) return { error: user.error };
  if (!user.data) return { error: 'UNAUTHORIZED' };
  const workspace = await loadKeyWorkspace({ workspaceId, user: user.data });
  if (workspace.error) return { error: workspace.error };
  if (!workspace.data) return { error: 'UNAUTHORIZED' };
  const browser = await getBrowserInstanceByPublicId({ workspaceId, publicId: browserPublicId });
  if (browser.error) return { error: browser.error };
  return { data: browser.data ? browser.data.internalBrowserId || null : null };
};

// The web app path's lookup: a live session, and the browser in its active
// workspace, the same as the browser's own page checks.
const authorizeSessionBrowser = async ({ cookie, publicId }) => {
  const session = readSessionCookieHeader(cookie);
  if (!session) return { error: 'UNAUTHORIZED' };
  const user = await userForSession(session);
  if (user.error) return { error: user.error };
  if (!user.data) return { error: 'UNAUTHORIZED' };
  const workspace = await activeWorkspaceFor(user.data);
  if (!workspace) return { error: 'UNAUTHORIZED' };
  const browser = await getBrowserInstanceByPublicId({ workspaceId: workspace.id, publicId });
  return { data: browser.data ? browser.data.internalBrowserId || null : null };
};

// Browsers send the session cookie with a websocket from any site, so only the
// app's own pages may use it. Production pins the origin; development has no
// fixed hostname, so it matches the Host header.
const isOwnOrigin = (req) => {
  const origin = req.headers.origin;
  if (!origin) return false;
  if (config.publicOrigin) return origin === config.publicOrigin;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
};

// Replies with a real status line before the handshake is accepted; after a 101 only an opaque close code is possible.
const refuseUpgrade = (socket, status, reason, headers = '') => {
  if (socket.writable) {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\n${headers}Connection: close\r\nContent-Length: 0\r\n\r\n`);
  }
  socket.destroy();
};

const closePeer = (peer, code, reason) => {
  if (peer.readyState !== WebSocket.OPEN && peer.readyState !== WebSocket.CONNECTING) {
    return;
  }
  if (!code || UNSENDABLE_CLOSE_CODES.has(code)) {
    peer.close();
    return;
  }
  peer.close(code, reason);
};

// Pumps one relay direction; round-trips ws's isBinary flag, or binary payloads get mangled by UTF-8 validation.
const forward = (from, to) => {
  let paused = false;
  const resumeWhenDrained = () => {
    if (paused && to.bufferedAmount <= SEND_BUFFER_HIGH_WATER_MARK) {
      paused = false;
      from.resume();
    }
  };
  from.on('message', (data, isBinary) => {
    if (to.readyState !== WebSocket.OPEN) {
      return;
    }
    // The callback fires once this payload has reached the socket, which is the
    // point the buffer has room again.
    to.send(data, { binary: isBinary }, resumeWhenDrained);
    if (!paused && to.bufferedAmount > SEND_BUFFER_HIGH_WATER_MARK) {
      paused = true;
      from.pause();
    }
  });
  // Forward pings too: ws answers them itself, which would fake liveness and let a proxy drop an idle-looking connection.
  from.on('ping', (data) => {
    if (to.readyState === WebSocket.OPEN) {
      to.ping(data);
    }
  });
  from.on('pong', (data) => {
    if (to.readyState === WebSocket.OPEN) {
      to.pong(data);
    }
  });
  from.on('close', (code, reason) => closePeer(to, code, reason));
  // Swallow errors so an unhandled 'error' event cannot crash the process; the 'close' after it propagates shutdown to the peer.
  from.on('error', () => {});
};

/** @type {Map<string, Set<WebSocket>>} */
const cdpClients = new Map();

const trackCdpClient = (browserId, client) => {
  const clients = cdpClients.get(browserId) ?? new Set();
  cdpClients.set(browserId, clients.add(client));
  client.once('close', () => {
    clients.delete(client);
    if (clients.size === 0 && cdpClients.get(browserId) === clients) {
      cdpClients.delete(browserId);
    }
  });
};

/** @param {string} browserId */
const hasCdpClient = (browserId) => cdpClients.has(browserId);

/** Relays a CDP websocket to a browser in a local VM; `server` is typed narrowly because @hono/node-server's serve() returns a union covering an HTTP/2 server too. @param {{server: {on: (event: 'upgrade', listener: (req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => void) => unknown}, cdpUrlFor?: (params: {browserId: string}) => string | null | Promise<string | null>, browserExists?: (params: {browserId: string}) => Promise<{data?: boolean, error?: string}>}} params @returns {{close: () => Promise<void>, goAway: () => Promise<void>}} */
const mountCdpRelay = ({
  server,
  cdpUrlFor = browserCdpUrl,
  browserExists: checkBrowserExists = browserExists,
  authorizeApiBrowser: authorizeApi = authorizeApiBrowser,
  authorizeSessionBrowser: authorizeSession = authorizeSessionBrowser,
  useBrowserHandle = useHandleInDatabase,
  authorizeHandleBrowser: authorizeHandle = authorizeHandleBrowser,
  sessionCheckInterval = SESSION_CHECK_INTERVAL
}) => {
  const wss = new WebSocketServer({ noServer: true, ...RELAY_SOCKET_OPTIONS });
  /** @type {Set<WebSocket>} */
  const sockets = new Set();

  const track = (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };

  // A session can run for hours, so it checks its credential again, as sent when it opened.
  /** @type {Set<{client: WebSocket, upstream: WebSocket, browserId: string, authorize: () => Promise<{data?: string | null, error?: string}>}>} */
  const sessions = new Set();

  const checkSession = async (session) => {
    /** @type {{data?: string | null, error?: string}} */
    let authorized;
    try {
      authorized = await session.authorize();
    } catch (error) {
      authorized = { error: String(error) };
    }
    if (authorized.error && authorized.error !== 'UNAUTHORIZED') {
      // A failed check is not a revoked credential: keep the session, and try again next time.
      consola.warn('CDP relay could not check the credential of a session', {
        'event.domain': 'cdp',
        'rb.browser_id': session.browserId,
        'error.type': String(authorized.error)
      });
      return;
    }
    if (authorized.data === session.browserId) {
      return;
    }
    sessions.delete(session);
    consola.info('CDP relay closed a session whose credential no longer works', {
      'event.domain': 'cdp',
      'rb.browser_id': session.browserId
    });
    session.client.close(REVOKED_CLOSE_CODE, 'Credential no longer valid');
    // Not left to the close handshake: nothing more may reach the browser.
    session.upstream.terminate();
  };

  // One check at a time; a request that comes in during one runs right after it.
  let checking = null;
  let checkAgain = false;
  const checkSessions = () => {
    if (checking) {
      checkAgain = true;
      return checking;
    }
    checking = Promise.all([...sessions].map(checkSession)).finally(() => {
      checking = null;
      if (checkAgain) {
        checkAgain = false;
        void checkSessions();
      }
    });
    return checking;
  };
  const checkTimer = setInterval(() => void checkSessions(), sessionCheckInterval);
  checkTimer.unref();
  const stopListening = onRecheckApiSessions(() => void checkSessions());

  // For the API path: the client gets the documented close code instead of a status line.
  const closeAsUnreachable = (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (client) => {
      client.close(UNREACHABLE_CLOSE_CODE, 'Browser unreachable');
    });
  };

  // authorize checks the credential again while the session is open. viaApi
  // picks the REST API's way of failing: a close code, not a status line.
  // handleId names a handle in the logs; never log the handle itself.
  const relay = ({ req, socket, head, browserId, upstreamUrl, authorize, viaApi, handleId = null }) => {
    const closeCodeOnFailure = viaApi;
    const handleLog = handleId ? { 'cdp.handle_id': handleId } : {};
    const upstream = new WebSocket(upstreamUrl, {
      ...RELAY_SOCKET_OPTIONS,
      handshakeTimeout: CDP_TIMEOUT
    });
    track(upstream);

    /** @type {'dialing' | 'relaying' | 'aborted'} */
    let state = 'dialing';
    const startedAt = Date.now();

    // Covers the client vanishing mid-dial or ws rejecting its handshake; otherwise the upstream dials for nobody.
    const abortDial = () => {
      if (state !== 'dialing') {
        return;
      }
      state = 'aborted';
      upstream.terminate();
    };
    socket.once('close', abortDial);
    socket.once('error', abortDial);

    const giveUp = (error) => {
      if (state !== 'dialing') {
        return;
      }
      state = 'aborted';
      socket.off('close', abortDial);
      socket.off('error', abortDial);
      consola.warn('CDP relay could not reach the browser', {
        'event.domain': 'cdp',
        'rb.browser_id': browserId,
        ...handleLog,
        'error.type': String(error)
      });
      if (closeCodeOnFailure) {
        closeAsUnreachable(req, socket, head);
      } else {
        refuseUpgrade(socket, 502, 'Bad Gateway');
      }
    };

    upstream.once('open', () => {
      if (state !== 'dialing') {
        upstream.terminate();
        return;
      }
      // Nothing may reach the browser before the client exists; pause() is a no-op while CONNECTING, so this is where it first takes effect.
      upstream.pause();
      wss.handleUpgrade(req, socket, head, (client) => {
        state = 'relaying';
        socket.off('close', abortDial);
        socket.off('error', abortDial);
        track(client);
        const session = { client, upstream, browserId, authorize };
        sessions.add(session);
        client.once('close', () => sessions.delete(session));
        trackCdpClient(browserId, client);
        forward(client, upstream);
        forward(upstream, client);
        upstream.resume();

        consola.log('CDP relay opened', { 'event.domain': 'cdp', 'rb.browser_id': browserId, ...handleLog });
        // Whichever side goes first ends the relay; the log is emitted once.
        let logged = false;
        const logClose = (initiator) => (code) => {
          if (logged) {
            return;
          }
          logged = true;
          consola.log('CDP relay closed', {
            'event.domain': 'cdp',
            'rb.browser_id': browserId,
            ...handleLog,
            'ws.close_code': code,
            'ws.close_initiator': initiator,
            'cdp.duration_ms': Date.now() - startedAt
          });
        };
        client.once('close', logClose('client'));
        upstream.once('close', logClose('browser'));
      });
    });

    upstream.once('error', giveUp);
    // A handshake that fails without an error event, or an upstream that dies
    // mid-dial, would leave the client waiting forever.
    upstream.once('close', () => giveUp('closed before the handshake completed'));
  };

  // The web app path: the session cookie, sent from the app's own page.
  const resolveSessionBrowser = async (req, socket, publicId) => {
    if (!isOwnOrigin(req)) {
      refuseUpgrade(socket, 403, 'Forbidden');
      return null;
    }
    const authorized = await authorizeSession({ cookie: req.headers.cookie, publicId });
    if (authorized.error === 'UNAUTHORIZED') {
      refuseUpgrade(socket, 401, 'Unauthorized');
      return null;
    }
    if (authorized.error) {
      consola.warn('CDP relay could not check a session', {
        'event.domain': 'cdp',
        'error.type': String(authorized.error)
      });
      refuseUpgrade(socket, 503, 'Service Unavailable');
      return null;
    }
    // Not in this workspace, or not provisioned yet: either way there is nothing to reach.
    if (!authorized.data) {
      refuseUpgrade(socket, 404, 'Not Found');
      return null;
    }
    return authorized.data;
  };

  // The REST API path: a Bearer API key, and a browser in that key's workspace.
  const resolveApiBrowser = async (req, socket, publicId) => {
    const authorized = await authorizeApi({ authorization: req.headers.authorization, publicId });
    if (authorized.error === 'UNAUTHORIZED') {
      refuseUpgrade(socket, 401, 'Unauthorized', 'WWW-Authenticate: Bearer\r\n');
      return null;
    }
    if (authorized.error) {
      consola.warn('API could not check a key for a CDP connection', {
        'event.domain': 'api',
        'error.type': String(authorized.error)
      });
      refuseUpgrade(socket, 503, 'Service Unavailable');
      return null;
    }
    // Not in this workspace, or not provisioned yet: either way there is nothing to reach.
    if (!authorized.data) {
      refuseUpgrade(socket, 404, 'Not Found');
      return null;
    }
    return authorized.data;
  };

  // The handle path: an unguessable handle in the URL is the only credential.
  // Every attempt takes one use; a spent or expired handle is deleted and gets
  // 410, the same as one that never existed. Returns what the relay needs, or
  // null once the upgrade has been refused.
  const resolveHandleBrowser = async (socket, handle) => {
    if (!isWellFormedBrowserHandle(handle)) {
      refuseUpgrade(socket, 400, 'Bad Request');
      return null;
    }
    const used = await useBrowserHandle({ handle });
    if (used.error) {
      consola.warn('CDP relay could not use a browser handle', {
        'event.domain': 'cdp',
        'error.type': String(used.error)
      });
      refuseUpgrade(socket, 503, 'Service Unavailable');
      return null;
    }
    if (!used.data) {
      refuseUpgrade(socket, 410, 'Gone');
      return null;
    }
    const { handleId, userId, workspaceId, browserPublicId } = used.data;
    const authorize = () => authorizeHandle({ userId, workspaceId, browserPublicId });
    const authorized = await authorize();
    if (authorized.error === 'UNAUTHORIZED') {
      consola.warn('CDP relay refused a handle whose creator lost access', {
        'event.domain': 'cdp',
        'cdp.handle_id': handleId
      });
      refuseUpgrade(socket, 403, 'Forbidden');
      return null;
    }
    if (authorized.error) {
      consola.warn('CDP relay could not check the permission behind a handle', {
        'event.domain': 'cdp',
        'cdp.handle_id': handleId,
        'error.type': String(authorized.error)
      });
      refuseUpgrade(socket, 503, 'Service Unavailable');
      return null;
    }
    // The browser is gone, or not provisioned yet: nothing to reach.
    if (!authorized.data) {
      refuseUpgrade(socket, 404, 'Not Found');
      return null;
    }
    return { browserId: authorized.data, handleId, authorize };
  };

  const startRelay = async (req, socket, head, hasClientGone) => {
    // Nothing catches throws inside an 'upgrade' listener; fail only the one bad upgrade, never the whole server.
    try {
      const handle = handleCdpHandle(req.url);
      const sessionBrowserId = sessionCdpBrowserId(req.url);
      const apiBrowserId = sessionBrowserId === null ? apiCdpBrowserId(req.url) : null;
      if (handle === null && sessionBrowserId === null && apiBrowserId === null) {
        refuseUpgrade(socket, 404, 'Not Found');
        return;
      }
      // A handle client has no API to read a close code from, so it gets status lines like the web app.
      const viaApi = apiBrowserId !== null;
      let handleId = null;
      let handleAuthorize = null;
      let browserId;
      if (handle !== null) {
        const resolved = await resolveHandleBrowser(socket, handle);
        browserId = resolved ? resolved.browserId : null;
        handleId = resolved ? resolved.handleId : null;
        handleAuthorize = resolved ? resolved.authorize : null;
      } else {
        browserId = viaApi
          ? await resolveApiBrowser(req, socket, apiBrowserId)
          : await resolveSessionBrowser(req, socket, sessionBrowserId);
      }
      if (browserId === null) {
        return;
      }
      // Ask the server before dialing: a stopped browser gets a clean status here instead of an opaque close code later.
      const probe = await checkBrowserExists({ browserId });
      if (probe.error) {
        consola.warn('CDP relay could not verify the browser exists', {
          'event.domain': 'cdp',
          'rb.browser_id': browserId,
          'error.type': String(probe.error)
        });
        refuseUpgrade(socket, 503, 'Service Unavailable');
        return;
      }
      if (!probe.data) {
        consola.warn('CDP relay refused a browser the server no longer has', {
          'event.domain': 'cdp',
          'rb.browser_id': browserId
        });
        refuseUpgrade(socket, 404, 'Not Found');
        return;
      }
      // The awaits above let the client leave; hasClientGone() sees half-closed sockets that destroyed/writable checks miss.
      if (hasClientGone()) {
        // Destroy the half-closed socket or it leaks and server.close() never finishes.
        socket.destroy();
        return;
      }
      const upstreamUrl = await cdpUrlFor({ browserId });
      // Resolving can take a while (CDP discovery retries); the client may have left since.
      if (hasClientGone()) {
        socket.destroy();
        return;
      }
      if (!upstreamUrl) {
        if (viaApi) {
          closeAsUnreachable(req, socket, head);
        } else {
          refuseUpgrade(socket, 503, 'Service Unavailable');
        }
        return;
      }
      relay({
        req,
        socket,
        head,
        browserId,
        upstreamUrl,
        viaApi,
        handleId,
        authorize:
          handleAuthorize ??
          (viaApi
            ? () => authorizeApi({ authorization: req.headers.authorization, publicId: apiBrowserId })
            : () => authorizeSession({ cookie: req.headers.cookie, publicId: sessionBrowserId }))
      });
    } catch (error) {
      consola.error('CDP relay failed to start', {
        'event.domain': 'cdp',
        'error.type': String(error)
      });
      refuseUpgrade(socket, 500, 'Internal Server Error');
    }
  };

  server.on('upgrade', (req, socket, head) => {
    // Attach this before the first await: a listener-less error event throws, and the client can vanish during lookups.
    socket.on('error', () => {});
    // Watch 'end' as well as 'close': a half-closed socket looks alive but will never finish the handshake.
    let clientGone = false;
    const markClientGone = () => {
      clientGone = true;
    };
    socket.once('end', markClientGone);
    socket.once('close', markClientGone);
    // Not awaited, and it never rejects: startRelay catches everything, because an
    // unhandled rejection here would be as fatal as a throw.
    void startRelay(req, socket, head, () => clientGone);
  });

  return {
    goAway: async () => {
      const closing = [...sessions].map(({ client }) => {
        const closed = new Promise((resolve) => client.once('close', resolve));
        client.close(GOING_AWAY_CLOSE_CODE, GOING_AWAY_REASON);
        return closed;
      });
      let timer;
      await Promise.race([
        Promise.all(closing),
        new Promise((resolve) => {
          timer = setTimeout(resolve, GOING_AWAY_HANDSHAKE_TIMEOUT);
        })
      ]);
      clearTimeout(timer);
    },
    close: async () => {
      clearInterval(checkTimer);
      stopListening();
      sessions.clear();
      for (const socket of sockets) {
        socket.terminate();
      }
      sockets.clear();
      await new Promise((resolve) => {
        wss.close(() => resolve(undefined));
      });
    }
  };
};

// --- A CDP client for driving a browser directly ------------------------------
// Unlike the relay above, which only forwards bytes, this speaks the protocol
// itself, using the internal browserId (never the public one).

const openCdpConnection = (url) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { ...RELAY_SOCKET_OPTIONS, handshakeTimeout: CDP_TIMEOUT });
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });

// Commands run one at a time, so a single id-matched listener pairs each response with its command; other events are ignored.
const sendCdpCommand = (socket, id, method, params, sessionId) =>
  new Promise((resolve, reject) => {
    const onMessage = (raw) => {
      /** @type {any} */
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (message.id !== id) {
        return;
      }
      socket.off('message', onMessage);
      if (message.error) {
        reject(new Error(message.error.message || `${method} failed`));
      } else {
        resolve(message.result);
      }
    };
    socket.on('message', onMessage);
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

const withTimeout = (promise, ms, message) => {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const cdpErrorMessage = (error) => (error instanceof Error ? error.message : String(error));

// Opens a session with a `send` helper plus the raw socket; connect failures are logged here, the one place still holding the dialed URL.
const withCdpSession = async (url) => {
  let socket;
  try {
    socket = await withTimeout(openCdpConnection(url), CDP_TIMEOUT, 'CONNECT_TIMEOUT');
  } catch (error) {
    consola.error('CDP connect failed', {
      'event.domain': 'cdp',
      'rb.cdp_url': url,
      'error.type': cdpErrorMessage(error)
    });
    throw error;
  }
  let nextId = 0;
  const send = (method, params, sessionId) =>
    withTimeout(sendCdpCommand(socket, (nextId += 1), method, params, sessionId), CDP_TIMEOUT, `${method}_TIMEOUT`);
  return { socket, send };
};

// The same quality as the screencast frames (SCREENCAST_OPTIONS in screencast.js).
const SCREENSHOT_QUALITY = 60;

/** Captures a JPEG screenshot of one page target over CDP; an unknown pageId is a caller-facing miss, not a protocol error. @param {{browserId: string, pageId: string, cdpUrlFor?: (params: {browserId: string}) => string | null | Promise<string | null>}} params @returns {Promise<{data?: Buffer, error?: string}>} */
const capturePageScreenshot = async ({ browserId, pageId, cdpUrlFor = browserCdpUrl }) => {
  const url = await cdpUrlFor({ browserId });
  if (!url) {
    return { error: 'CDP_URL_UNAVAILABLE' };
  }
  /** @type {{socket: WebSocket, send: (method: string, params: any, sessionId?: string) => Promise<any>}} */
  let session;
  try {
    session = await withCdpSession(url);
  } catch (error) {
    return { error: cdpErrorMessage(error) };
  }
  try {
    const { targetInfos } = await session.send('Target.getTargets', {});
    const page = Array.isArray(targetInfos)
      ? targetInfos.find((target) => target.type === 'page' && target.targetId === pageId)
      : undefined;
    if (!page) {
      return { error: 'NO_SUCH_PAGE' };
    }
    const { sessionId } = await session.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    const { data } = await session.send(
      'Page.captureScreenshot',
      { format: 'jpeg', quality: SCREENSHOT_QUALITY },
      sessionId
    );
    return { data: Buffer.from(data, 'base64') };
  } catch (error) {
    consola.error('CDP command failed while capturing a page screenshot', {
      'event.domain': 'cdp',
      'rb.browser_id': browserId,
      'rb.page_id': pageId,
      'error.type': cdpErrorMessage(error)
    });
    return { error: cdpErrorMessage(error) };
  } finally {
    session.socket.terminate();
  }
};

/** Lists a browser's open page targets over CDP, as full TargetInfo (title and url come free) with non-page targets left out. @param {{browserId: string, cdpUrlFor?: (params: {browserId: string}) => string | null | Promise<string | null>}} params @returns {Promise<{data?: Array<{targetId: string, type: string, title: string, url: string, attached: boolean}>, error?: string}>} */
const listBrowserPages = async ({ browserId, cdpUrlFor = browserCdpUrl }) => {
  const url = await cdpUrlFor({ browserId });
  if (!url) {
    return { error: 'CDP_URL_UNAVAILABLE' };
  }
  /** @type {{socket: WebSocket, send: (method: string, params: any, sessionId?: string) => Promise<any>}} */
  let session;
  try {
    session = await withCdpSession(url);
  } catch (error) {
    return { error: cdpErrorMessage(error) };
  }
  try {
    const { targetInfos } = await session.send('Target.getTargets', {});
    const pages = Array.isArray(targetInfos) ? targetInfos.filter((target) => target.type === 'page') : [];
    return { data: pages };
  } catch (error) {
    consola.error('CDP command failed while listing browser pages', {
      'event.domain': 'cdp',
      'rb.browser_id': browserId,
      'error.type': cdpErrorMessage(error)
    });
    return { error: cdpErrorMessage(error) };
  } finally {
    session.socket.terminate();
  }
};

const readBrowserState = async ({ browserId, cdpUrlFor = browserCdpUrl }) => {
  /** @type {{socket: WebSocket, send: (method: string, params: any, sessionId?: string) => Promise<any>} | undefined} */
  let session;
  try {
    const url = await cdpUrlFor({ browserId });
    if (!url) {
      return { error: 'CDP_URL_UNAVAILABLE' };
    }
    session = await withCdpSession(url);
    const { targetInfos } = await session.send('Target.getTargets', {});
    const { product } = await session.send('Browser.getVersion', {});
    const pageUrls = targetInfos.filter(({ type }) => type === 'page').map(({ url: pageUrl }) => pageUrl);
    return { data: { version: String(product).split('/')[1] ?? '', pageUrls } };
  } catch (error) {
    return { error: cdpErrorMessage(error) };
  } finally {
    session?.socket.terminate();
  }
};

/** Navigates the browser's current page (its first `type: 'page'` target) right after provisioning, so something shows instead of Chrome's blank tab. @param {{browserId: string, url: string, cdpUrlFor?: (params: {browserId: string}) => string | null | Promise<string | null>}} params @returns {Promise<{data?: true, error?: string}>} */
const navigateBrowserToUrl = async ({ browserId, url, cdpUrlFor = browserCdpUrl }) => {
  const cdpUrl = await cdpUrlFor({ browserId });
  if (!cdpUrl) {
    return { error: 'CDP_URL_UNAVAILABLE' };
  }
  /** @type {{socket: WebSocket, send: (method: string, params: any, sessionId?: string) => Promise<any>}} */
  let session;
  try {
    session = await withCdpSession(cdpUrl);
  } catch (error) {
    return { error: cdpErrorMessage(error) };
  }
  try {
    const { targetInfos } = await session.send('Target.getTargets', {});
    const page = Array.isArray(targetInfos) ? targetInfos.find((target) => target.type === 'page') : undefined;
    if (!page) {
      return { error: 'NO_PAGE_TARGET' };
    }
    const { sessionId } = await session.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await session.send('Page.navigate', { url }, sessionId);
    return { data: true };
  } catch (error) {
    consola.error('CDP command failed while navigating a browser page', {
      'event.domain': 'cdp',
      'rb.browser_id': browserId,
      'error.type': cdpErrorMessage(error)
    });
    return { error: cdpErrorMessage(error) };
  } finally {
    session.socket.terminate();
  }
};

/** Reads the accessibility tree of the browser's current page (its first `type: 'page'` target, as the playground uses), so the LLM knows what is on it. @param {{browserId: string, cdpUrlFor?: (params: {browserId: string}) => string | null | Promise<string | null>}} params @returns {Promise<{data?: {url: string, title: string, nodes: any[]}, error?: string}>} */
const readPageAccessibility = async ({ browserId, cdpUrlFor = browserCdpUrl }) => {
  const url = await cdpUrlFor({ browserId });
  if (!url) {
    return { error: 'CDP_URL_UNAVAILABLE' };
  }
  /** @type {{socket: WebSocket, send: (method: string, params: any, sessionId?: string) => Promise<any>}} */
  let session;
  try {
    session = await withCdpSession(url);
  } catch (error) {
    return { error: cdpErrorMessage(error) };
  }
  try {
    const { targetInfos } = await session.send('Target.getTargets', {});
    const page = Array.isArray(targetInfos) ? targetInfos.find((target) => target.type === 'page') : undefined;
    if (!page) {
      return { error: 'NO_PAGE_TARGET' };
    }
    const { sessionId } = await session.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    const { nodes } = await session.send('Accessibility.getFullAXTree', {}, sessionId);
    return { data: { url: page.url, title: page.title, nodes: Array.isArray(nodes) ? nodes : [] } };
  } catch (error) {
    consola.error('CDP command failed while reading the accessibility tree', {
      'event.domain': 'cdp',
      'rb.browser_id': browserId,
      'error.type': cdpErrorMessage(error)
    });
    return { error: cdpErrorMessage(error) };
  } finally {
    session.socket.terminate();
  }
};

/** Liveness probe: true if the CDP handshake opens; an unconfigured origin counts as false, like any failure. @param {{browserId: string, cdpUrlFor?: (params: {browserId: string}) => string | null | Promise<string | null>}} params @returns {Promise<{data: boolean}>} */
const checkCdpConnection = async ({ browserId, cdpUrlFor = browserCdpUrl }) => {
  const url = await cdpUrlFor({ browserId });
  if (!url) {
    return { data: false };
  }
  let socket;
  try {
    socket = await withTimeout(openCdpConnection(url), CDP_TIMEOUT, 'CONNECT_TIMEOUT');
  } catch {
    return { data: false };
  }
  socket.terminate();
  return { data: true };
};

export {
  sessionCdpBrowserId,
  authorizeSessionBrowser,
  apiCdpBrowserId,
  handleCdpHandle,
  authorizeHandleBrowser,
  UNREACHABLE_CLOSE_CODE,
  REVOKED_CLOSE_CODE,
  GOING_AWAY_CLOSE_CODE,
  mountCdpRelay,
  hasCdpClient,
  RELAY_SOCKET_OPTIONS,
  CDP_MAX_PAYLOAD,
  capturePageScreenshot,
  listBrowserPages,
  readBrowserState,
  navigateBrowserToUrl,
  readPageAccessibility,
  checkCdpConnection,
  withCdpSession
};
