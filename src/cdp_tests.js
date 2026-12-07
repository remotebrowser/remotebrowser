import test from 'node:test';
import assert from 'node:assert/strict';

const { describe } = test;

process.env.PGLITE_DATA_DIR = 'memory://';

const { sessionCdpBrowserId } = await import('./cdp.js');
const { closeDatabase, getDatabase } = await import('./db/database.js');
const { recheckApiSessions } = await import('./routes/api/sessions.js');

// BROWSER_ID is the public id a client sends; UPSTREAM_ID is what the stubbed
// check resolves it to and what the relay must dial.
const BROWSER_ID = 'Babc234';
const UPSTREAM_ID = 'br-42';
const CDP_PATH = `/cdp/${BROWSER_ID}`;

describe('sessionCdpBrowserId', () => {
  test('returns the browser id from a CDP upgrade path', () => {
    assert.equal(sessionCdpBrowserId(CDP_PATH), BROWSER_ID);
  });

  test('ignores a query string', () => {
    assert.equal(sessionCdpBrowserId(`${CDP_PATH}?x=1`), BROWSER_ID);
  });

  test('returns null for any path that is not a CDP upgrade path', () => {
    for (const path of [
      `${CDP_PATH}/`,
      `${CDP_PATH}/extra`,
      '/cdp/',
      `/cdp/a/${BROWSER_ID}`,
      `/CDP/${BROWSER_ID}`,
      `/api/v1/browsers/${BROWSER_ID}/cdp`,
      '/cdp',
      '/',
      ''
    ]) {
      assert.equal(sessionCdpBrowserId(path), null, `for ${JSON.stringify(path)}`);
    }
  });
});

import http from 'node:http';
import crypto from 'node:crypto';
import { consola } from 'consola/basic';
import { WebSocket, WebSocketServer } from 'ws';

const {
  mountCdpRelay,
  apiCdpBrowserId,
  handleCdpHandle,
  UNREACHABLE_CLOSE_CODE,
  REVOKED_CLOSE_CODE,
  RELAY_SOCKET_OPTIONS,
  CDP_MAX_PAYLOAD,
  capturePageScreenshot,
  listBrowserPages,
  navigateBrowserToUrl,
  readPageAccessibility,
  checkCdpConnection
} = await import('./cdp.js');

// The relay logs every connection it opens and closes. Silenced so the suite's
// own output stays readable; the logging case below replaces the methods
// directly, which bypasses the level.
consola.level = -999;

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitUntil = async (condition, timeoutMs = 5000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) {
      return true;
    }
    await settle(10);
  }
  return false;
};

// A stub standing in for the browser's own CDP endpoint. Records
// the path the relay dialed, and hands each accepted socket to the test.
const startUpstream = (onConnection) =>
  new Promise((resolve) => {
    const dialed = [];
    const wss = new WebSocketServer({ port: 0, perMessageDeflate: false, maxPayload: 0 });
    wss.on('connection', (socket, req) => {
      dialed.push(req.url);
      onConnection?.(socket);
    });
    wss.once('listening', () =>
      resolve({
        port: wss.address().port,
        dialed,
        close: () =>
          new Promise((done) => {
            for (const client of wss.clients) {
              client.terminate();
            }
            wss.close(done);
          })
      })
    );
  });

// Stands in for the session check and the workspace lookup, which are covered
// in src/middleware/auth_tests.js and src/middleware/workspace_tests.js. Only
// SESSION_COOKIE may reach BROWSER_ID.
const SESSION_COOKIE = 'session=test-session';
const defaultAuthorizeSession = async ({ cookie, publicId }) => {
  if (cookie !== SESSION_COOKIE) return { error: 'UNAUTHORIZED' };
  return { data: publicId === BROWSER_ID ? UPSTREAM_ID : null, browserInstanceId: 42 };
};

// Stands in for the VM existence check. Injected so relay tests stay
// socket-only; the check is covered in src/vms_tests.js.
const defaultBrowserExists = async () => ({ data: true });

// Stands in for the API key check and the workspace lookup, which are covered in
// src/middleware/apikey_tests.js. Only API_KEY may reach API_BROWSER_ID.
const API_KEY = 'sk-rb-v1-test';
const API_BROWSER_ID = 'Bapi234';
const defaultAuthorizeApi = async ({ authorization, publicId }) => {
  if (authorization !== `Bearer ${API_KEY}`) return { error: 'UNAUTHORIZED' };
  return { data: publicId === API_BROWSER_ID ? UPSTREAM_ID : null };
};

// Records every session check the relay attempts, so a test can assert that a
// foreign origin never reaches the database at all.
const recordingAuthorizeSession = (respond = defaultAuthorizeSession) => {
  const checks = [];
  return {
    checks,
    authorizeSessionBrowser: async (params) => {
      checks.push(params.publicId);
      return respond(params);
    }
  };
};

// The relay under test, on a real HTTP server, with the upstream URL injected so
// it points at the stub's ephemeral port rather than at a VM.
const startRelay = ({
  cdpUrlFor,
  browserExists = defaultBrowserExists,
  authorizeApiBrowser = defaultAuthorizeApi,
  authorizeSessionBrowser = defaultAuthorizeSession,
  useBrowserHandle,
  authorizeHandleBrowser,
  sessionCheckInterval
}) =>
  new Promise((resolve) => {
    const server = http.createServer((_req, res) => res.writeHead(426).end());
    const relay = mountCdpRelay({
      server,
      cdpUrlFor,
      browserExists,
      authorizeApiBrowser,
      authorizeSessionBrowser,
      useBrowserHandle,
      authorizeHandleBrowser,
      sessionCheckInterval
    });
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        close: async () => {
          await relay.close();
          await new Promise((done) => server.close(done));
        }
      })
    );
  });

const upstreamUrlFor =
  (port) =>
  ({ browserId }) =>
    `ws://127.0.0.1:${port}/api/v1/browsers/${browserId}/cdp`;

// What the app's own page sends: its origin and the session cookie.
const pageHeaders = (port) => ({ origin: `http://127.0.0.1:${port}`, cookie: SESSION_COOKIE });

// Resolves with the open socket, or rejects with the HTTP status the relay
// answered the upgrade with. Sent as if from the app's own page.
const connect = (port, path) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
      perMessageDeflate: false,
      maxPayload: 0,
      headers: pageHeaders(port)
    });
    socket.once('open', () => resolve(socket));
    socket.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
    });
    socket.once('error', reject);
  });

// Like connect, with only the given headers, so a test can send an API key, or
// a foreign origin.
const connectWithHeaders = (port, path, headers) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { perMessageDeflate: false, maxPayload: 0, headers });
    socket.once('open', () => resolve(socket));
    socket.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { statusCode: res.statusCode, headers: res.headers }));
    });
    socket.once('error', reject);
  });

const nextMessage = (socket) =>
  new Promise((resolve) => socket.once('message', (data, isBinary) => resolve({ data, isBinary })));

const nextClose = (socket) =>
  new Promise((resolve) => socket.once('close', (code, reason) => resolve({ code, reason })));

// Each case builds its own stub upstream, relay and client, and tears all three
// down; a socket left open would keep the test process alive.
const withRelay = async (
  run,
  {
    onUpstreamConnection,
    browserExists,
    authorizeApiBrowser,
    authorizeSessionBrowser,
    useBrowserHandle,
    authorizeHandleBrowser
  } = {}
) => {
  const upstream = await startUpstream(onUpstreamConnection);
  const opened = [];
  /** @type {{port: number, close: () => Promise<void>} | undefined} */
  let relay;
  // Everything after the upstream is listening has to be torn down from a
  // finally that covers startRelay too: a leaked listening server keeps the test
  // process alive long past the failure that caused it.
  try {
    relay = await startRelay({
      cdpUrlFor: upstreamUrlFor(upstream.port),
      browserExists,
      authorizeApiBrowser,
      authorizeSessionBrowser,
      useBrowserHandle,
      authorizeHandleBrowser
    });
    await run({
      upstream,
      relay,
      connect: async (path = CDP_PATH) => {
        const socket = await connect(relay.port, path);
        opened.push(socket);
        return socket;
      }
    });
  } finally {
    for (const socket of opened) {
      socket.terminate();
    }
    await relay?.close();
    await upstream.close();
  }
};

// Captures the first upstream socket so a test can drive the browser end.
const upstreamSocket = () => {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, onUpstreamConnection: (socket) => resolve(socket) };
};

describe('mountCdpRelay', () => {
  // Session checked and id resolved; existence confirmed; then upstream dialed.
  test('checks the session, verifies the browser exists, and dials the upstream id', async () => {
    const checked = [];
    await withRelay(
      async ({ upstream, connect }) => {
        await connect(CDP_PATH);
        assert.deepEqual(checked, [UPSTREAM_ID], 'the existence check must use the resolved internal id');
        assert.deepEqual(upstream.dialed, [`/api/v1/browsers/${UPSTREAM_ID}/cdp`]);
      },
      {
        browserExists: async ({ browserId }) => {
          checked.push(browserId);
          return { data: true };
        }
      }
    );
  });

  // The probe turns an opaque close for a stopped browser into a status line.
  test('answers 404 and does not dial when the browser no longer exists', async () => {
    const checked = [];
    await withRelay(
      async ({ upstream, relay }) => {
        await assert.rejects(connect(relay.port, CDP_PATH), (error) => {
          assert.equal(error.statusCode, 404);
          return true;
        });
        assert.deepEqual(checked, [UPSTREAM_ID]);
        assert.deepEqual(upstream.dialed, []);
      },
      {
        browserExists: async ({ browserId }) => {
          checked.push(browserId);
          return { data: false };
        }
      }
    );
  });

  test('answers 503 when the existence check itself fails', async () => {
    await withRelay(
      async ({ upstream, relay }) => {
        await assert.rejects(connect(relay.port, CDP_PATH), (error) => {
          assert.equal(error.statusCode, 503);
          return true;
        });
        assert.deepEqual(upstream.dialed, []);
      },
      { browserExists: async () => ({ error: 'NETWORK' }) }
    );
  });

  // The internal id is not a public id, and a browser elsewhere is out of reach.
  test('answers 404 for a browser the session cannot reach', async () => {
    await withRelay(async ({ upstream, relay }) => {
      for (const segment of [UPSTREAM_ID, 'Bother2', '..%2f..%2fetc', 'x'.repeat(400)]) {
        await assert.rejects(
          connect(relay.port, `/cdp/${segment}`),
          (error) => {
            assert.equal(error.statusCode, 404, `for ${segment}`);
            return true;
          },
          `for ${segment}`
        );
      }
      assert.deepEqual(upstream.dialed, []);
    });
  });

  test('answers 401, and dials nothing, without a valid session cookie', async () => {
    await withRelay(async ({ upstream, relay }) => {
      const origin = `http://127.0.0.1:${relay.port}`;
      for (const headers of [{ origin }, { origin, cookie: 'session=wrong' }]) {
        await assert.rejects(connectWithHeaders(relay.port, CDP_PATH, headers), (error) => {
          assert.equal(error.statusCode, 401);
          return true;
        });
      }
      assert.deepEqual(upstream.dialed, []);
    });
  });

  // Browsers send the cookie with a websocket from any site, so another site
  // must not be able to ride on it.
  test('answers 403, and checks nothing, for a missing or foreign origin', async () => {
    const recorder = recordingAuthorizeSession();
    await withRelay(
      async ({ upstream, relay }) => {
        for (const origin of [undefined, 'https://evil.example', `http://127.0.0.1:${relay.port + 1}`, 'null']) {
          const headers = origin ? { origin, cookie: SESSION_COOKIE } : { cookie: SESSION_COOKIE };
          await assert.rejects(
            connectWithHeaders(relay.port, CDP_PATH, headers),
            (error) => {
              assert.equal(error.statusCode, 403, `for ${origin}`);
              return true;
            },
            `for ${origin}`
          );
        }
        assert.deepEqual(recorder.checks, [], 'no session check for a foreign origin');
        assert.deepEqual(upstream.dialed, []);
      },
      { authorizeSessionBrowser: recorder.authorizeSessionBrowser }
    );
  });

  // The session check is the first await; the client can leave during it.
  test('does not dial or crash when the client disappears during the session check', async () => {
    let lookupStarted = false;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    await withRelay(
      async ({ upstream, relay }) => {
        const socket = new WebSocket(`ws://127.0.0.1:${relay.port}${CDP_PATH}`, { headers: pageHeaders(relay.port) });
        socket.on('error', () => {});
        assert.ok(await waitUntil(() => lookupStarted), 'the session check should have started');
        socket.terminate();
        await settle(50);
        release();
        await settle(100);
        assert.deepEqual(upstream.dialed, [], 'no browser may be dialed for a client that already left');
        // Server must still serve, not have died on unhandled error; probed via ws not fetch.
        await assert.rejects(connect(relay.port, '/nope'), (error) => {
          assert.equal(error.statusCode, 404, 'the server must still be up');
          return true;
        });
      },
      {
        authorizeSessionBrowser: async () => {
          lookupStarted = true;
          await gate;
          return { data: UPSTREAM_ID };
        }
      }
    );
  });

  test('answers 503 when the session check itself fails', async () => {
    await withRelay(
      async ({ upstream, relay }) => {
        await assert.rejects(connect(relay.port, CDP_PATH), (error) => {
          assert.equal(error.statusCode, 503);
          return true;
        });
        assert.deepEqual(upstream.dialed, []);
      },
      { authorizeSessionBrowser: async () => ({ error: 'NETWORK' }) }
    );
  });

  test('relays a text message from the client to the browser unchanged', async () => {
    const browser = upstreamSocket();
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;
        const received = nextMessage(socket);
        client.send(JSON.stringify({ id: 1, method: 'Page.enable' }));
        const { data, isBinary } = await received;
        assert.equal(isBinary, false, 'a text frame must stay a text frame');
        assert.equal(data.toString(), '{"id":1,"method":"Page.enable"}');
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  test('relays a text message from the browser to the client unchanged', async () => {
    const browser = upstreamSocket();
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;
        const received = nextMessage(client);
        socket.send(JSON.stringify({ id: 1, result: {} }));
        const { data, isBinary } = await received;
        assert.equal(isBinary, false);
        assert.equal(data.toString(), '{"id":1,"result":{}}');
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  // Not valid UTF-8; relay would replace with U+FFFD if forwarded as text.
  test('relays a binary message byte for byte in both directions', async () => {
    const browser = upstreamSocket();
    const payload = Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x80, 0x00, 0x7f, 0xc3, 0x28]);
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;

        const atBrowser = nextMessage(socket);
        client.send(payload, { binary: true });
        const upward = await atBrowser;
        assert.equal(upward.isBinary, true, 'a binary frame must stay binary');
        assert.ok(upward.data.equals(payload), 'bytes must survive client -> browser exactly');

        const atClient = nextMessage(client);
        socket.send(payload, { binary: true });
        const downward = await atClient;
        assert.equal(downward.isBinary, true);
        assert.ok(downward.data.equals(payload), 'bytes must survive browser -> client exactly');
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  test('relays a message far larger than a single TCP segment', async () => {
    const browser = upstreamSocket();
    const payload = crypto.randomBytes(2 * 1024 * 1024);
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;
        const received = nextMessage(socket);
        client.send(payload, { binary: true });
        const { data } = await received;
        assert.equal(data.length, payload.length);
        assert.ok(data.equals(payload));
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  // CDP messages (base64 screenshots) are large, but an unbounded frame could OOM the process; 32 MB is the cap.
  test('configures its sockets with a 32 MB payload limit and no compression', () => {
    assert.equal(RELAY_SOCKET_OPTIONS.maxPayload, 32 * 1024 * 1024);
    assert.equal(CDP_MAX_PAYLOAD, 32 * 1024 * 1024);
    assert.equal(RELAY_SOCKET_OPTIONS.perMessageDeflate, false);
  });

  // A frame past the cap must be dropped by ws (close 1009), not buffered; otherwise a client can OOM the process.
  test('closes the client when a frame exceeds the payload limit', async () => {
    await withRelay(async ({ connect }) => {
      const client = await connect();
      const closed = nextClose(client);
      client.send(Buffer.alloc(CDP_MAX_PAYLOAD + 1));
      const { code } = await closed;
      assert.equal(code, 1009);
    });
  });

  // Backpressure: browser stops reading; relay buffer fills; must pause client.
  test('stops reading from the client while the browser is not draining', async () => {
    const browser = upstreamSocket();
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;
        socket.pause();
        for (let index = 0; index < 64; index += 1) {
          client.send(Buffer.alloc(256 * 1024, index), { binary: true });
        }
        // Long enough that 16 MiB would drain into relay if no backpressure.
        await settle(300);
        assert.ok(
          client.bufferedAmount > 0,
          `the relay must stop reading, leaving the client unable to flush; bufferedAmount=${client.bufferedAmount}`
        );
        socket.resume();
        assert.ok(
          await waitUntil(() => client.bufferedAmount === 0),
          'the client must flush once the browser reads again'
        );
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  // Integrity: nothing dropped or reordered by pause and resume.
  test('delivers a paused-then-resumed burst intact and in order', async () => {
    const COUNT = 24;
    const chunk = 128 * 1024;
    const browser = upstreamSocket();
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;
        socket.pause();
        const seen = [];
        const done = new Promise((resolve) => {
          socket.on('message', (data) => {
            seen.push(data);
            if (seen.length === COUNT) {
              resolve();
            }
          });
        });
        for (let index = 0; index < COUNT; index += 1) {
          client.send(Buffer.alloc(chunk, index), { binary: true });
        }
        socket.resume();
        await done;
        assert.equal(seen.length, COUNT);
        for (let index = 0; index < COUNT; index += 1) {
          assert.ok(seen[index].equals(Buffer.alloc(chunk, index)), `message ${index} must arrive intact and in order`);
        }
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  test('propagates the close code and reason from the client to the browser', async () => {
    const browser = upstreamSocket();
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;
        const closed = nextClose(socket);
        client.close(4321, 'client done');
        const { code, reason } = await closed;
        assert.equal(code, 4321);
        assert.equal(reason.toString(), 'client done');
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  test('propagates the close code and reason from the browser to the client', async () => {
    const browser = upstreamSocket();
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;
        const closed = nextClose(client);
        socket.close(4009, 'browser gone');
        const { code, reason } = await closed;
        assert.equal(code, 4009);
        assert.equal(reason.toString(), 'browser gone');
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  // 1006 not sendable on wire; abrupt drop must become a close peer can receive.
  test('closes the client when the browser drops the connection abruptly', async () => {
    const browser = upstreamSocket();
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;
        const closed = nextClose(client);
        socket.terminate();
        const { code } = await closed;
        assert.ok(code >= 1000, `expected a real close code, got ${code}`);
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  test('answers 502 without upgrading when the browser cannot be reached', async () => {
    // Bound to a port nothing is listening on, so the dial is refused.
    const relay = await startRelay({ cdpUrlFor: () => 'ws://127.0.0.1:1/api/v1/browsers/foobar/cdp' });
    try {
      await assert.rejects(connect(relay.port, CDP_PATH), (error) => {
        assert.equal(error.statusCode, 502, 'the client must see a status line, not a mystery close code');
        return true;
      });
    } finally {
      await relay.close();
    }
  });

  test('answers 503 when no upstream URL can be built', async () => {
    const relay = await startRelay({ cdpUrlFor: () => null });
    try {
      await assert.rejects(connect(relay.port, CDP_PATH), (error) => {
        assert.equal(error.statusCode, 503);
        return true;
      });
    } finally {
      await relay.close();
    }
  });

  // Low-cardinality body with identifier as attribute; the cookie (a credential) never logged.
  test('logs the resolved browser id as an attribute, and never the cookie', async () => {
    const browser = upstreamSocket();
    const calls = [];
    const original = consola.log;
    consola.log = (...args) => calls.push(args);
    try {
      await withRelay(
        async ({ connect }) => {
          const client = await connect(CDP_PATH);
          await browser.promise;
          client.close(1000, 'done');
          assert.ok(await waitUntil(() => calls.length >= 2), `expected an open and a close line, got ${calls.length}`);
        },
        { onUpstreamConnection: browser.onUpstreamConnection }
      );
    } finally {
      consola.log = original;
    }
    const [opened, closed] = calls;
    assert.equal(opened[0], 'CDP relay opened');
    assert.equal(opened[1]['rb.browser_id'], UPSTREAM_ID);
    assert.equal(opened[1]['event.domain'], 'cdp');
    assert.equal(closed[0], 'CDP relay closed');
    assert.equal(closed[1]['ws.close_code'], 1000);
    assert.equal(closed[1]['ws.close_initiator'], 'client');
    for (const [message, attributes] of calls) {
      assert.ok(!message.includes(UPSTREAM_ID), `the id must not be in the message body: ${message}`);
      const serialized = `${message} ${JSON.stringify(attributes)}`;
      assert.ok(!serialized.includes(SESSION_COOKIE), `the cookie must never be logged: ${serialized}`);
    }
  });

  // Exception in 'upgrade' listener is uncatchable; guard prevents one bad upgrade killing the server.
  test('answers 500 and keeps serving when resolving the upstream throws', async () => {
    const relay = await startRelay({
      cdpUrlFor: () => {
        throw new Error('resolver exploded');
      }
    });
    try {
      await assert.rejects(connect(relay.port, CDP_PATH), (error) => {
        assert.equal(error.statusCode, 500);
        return true;
      });
      // Still listening, rather than having taken the process with it.
      const res = await fetch(`http://127.0.0.1:${relay.port}/anything`);
      assert.equal(res.status, 426);
    } finally {
      await relay.close();
    }
  });

  test('answers 404 for a path that is not the CDP endpoint', async () => {
    await withRelay(async ({ relay }) => {
      await assert.rejects(connect(relay.port, `/browsers/${BROWSER_ID}`), (error) => {
        assert.equal(error.statusCode, 404);
        return true;
      });
    });
  });
});

describe('apiCdpBrowserId', () => {
  test('returns the browser id from a REST API CDP path, ignoring a query string', () => {
    assert.equal(apiCdpBrowserId('/api/v1/browsers/Bapi234/cdp'), 'Bapi234');
    assert.equal(apiCdpBrowserId('/api/v1/browsers/Bapi234/cdp?x=1'), 'Bapi234');
  });

  test('returns null for any other path', () => {
    for (const path of ['/api/v1/browsers/Bapi234', '/api/v1/browsers//cdp', '/api/v1/browsers/a/b/cdp', CDP_PATH]) {
      assert.equal(apiCdpBrowserId(path), null, `for ${path}`);
    }
  });
});

// An open session checks its credential again, so deleting a key, its expiry,
// signing out, or leaving the workspace ends what the credential already opened.
describe('mountCdpRelay closing sessions whose credential stopped working', () => {
  const API_PATH = '/api/v1/browsers/Bapi234/cdp';
  const AUTH = { authorization: `Bearer ${API_KEY}` };

  // The key check, with a switch to revoke the key or make the check fail.
  const switchableAuthorize = () => {
    const state = { outcome: 'valid', checks: 0 };
    return {
      state,
      authorizeApiBrowser: async (params) => {
        state.checks += 1;
        if (state.outcome === 'revoked') return { error: 'UNAUTHORIZED' };
        if (state.outcome === 'failing') return { error: 'DATABASE_DOWN' };
        return defaultAuthorizeApi(params);
      }
    };
  };

  // A relay with a stub upstream, and an API client already connected through it.
  const withApiSession = async (run, { sessionCheckInterval } = {}) => {
    const browser = upstreamSocket();
    const upstream = await startUpstream(browser.onUpstreamConnection);
    const auth = switchableAuthorize();
    const relay = await startRelay({
      cdpUrlFor: upstreamUrlFor(upstream.port),
      authorizeApiBrowser: auth.authorizeApiBrowser,
      sessionCheckInterval
    });
    const client = await connectWithHeaders(relay.port, API_PATH, AUTH);
    try {
      await run({ client, browserSocket: await browser.promise, auth, relay });
    } finally {
      client.terminate();
      await relay.close();
      await upstream.close();
    }
  };

  test(`closes the session with ${REVOKED_CLOSE_CODE} once the key is revoked, and cuts off the browser`, async () => {
    await withApiSession(async ({ client, browserSocket, auth }) => {
      const closed = nextClose(client);
      const browserClosed = nextClose(browserSocket);
      auth.state.outcome = 'revoked';
      recheckApiSessions();
      const { code } = await closed;
      assert.equal(code, REVOKED_CLOSE_CODE);
      await browserClosed;
    });
  });

  test('keeps the session while the key still works', async () => {
    await withApiSession(async ({ client, browserSocket, auth }) => {
      recheckApiSessions();
      assert.ok(await waitUntil(() => auth.state.checks >= 2));
      const received = nextMessage(browserSocket);
      client.send('{"id":1}');
      assert.equal(String((await received).data), '{"id":1}');
    });
  });

  // A database blip must not drop every open session.
  test('keeps the session when the check itself fails', async () => {
    await withApiSession(async ({ client, browserSocket, auth }) => {
      auth.state.outcome = 'failing';
      recheckApiSessions();
      assert.ok(await waitUntil(() => auth.state.checks >= 2));
      await settle(20);
      assert.equal(client.readyState, WebSocket.OPEN);
      const received = nextMessage(browserSocket);
      client.send('{"id":2}');
      assert.equal(String((await received).data), '{"id":2}');
    });
  });

  test('checks open sessions again on its own, without being asked', async () => {
    await withApiSession(
      async ({ client, auth }) => {
        const closed = nextClose(client);
        auth.state.outcome = 'revoked';
        const { code } = await closed;
        assert.equal(code, REVOKED_CLOSE_CODE);
      },
      { sessionCheckInterval: 20 }
    );
  });

  test(`closes a cookie session with ${REVOKED_CLOSE_CODE} once its session no longer works`, async () => {
    let signedOut = false;
    await withRelay(
      async ({ connect }) => {
        const client = await connect(CDP_PATH);
        const closed = nextClose(client);
        signedOut = true;
        recheckApiSessions();
        const { code } = await closed;
        assert.equal(code, REVOKED_CLOSE_CODE);
      },
      {
        authorizeSessionBrowser: async (params) =>
          signedOut ? { error: 'UNAUTHORIZED' } : defaultAuthorizeSession(params)
      }
    );
  });
});

describe('mountCdpRelay on the REST API path', () => {
  const API_PATH = '/api/v1/browsers/Bapi234/cdp';
  const AUTH = { authorization: `Bearer ${API_KEY}` };

  test('relays to the browser the API key may reach', async () => {
    await withRelay(async ({ upstream, relay }) => {
      const socket = await connectWithHeaders(relay.port, API_PATH, AUTH);
      socket.terminate();
      assert.deepEqual(upstream.dialed, [`/api/v1/browsers/${UPSTREAM_ID}/cdp`]);
    });
  });

  test('answers 401 with a Bearer challenge, and dials nothing, without a valid API key', async () => {
    await withRelay(async ({ upstream, relay }) => {
      for (const headers of [{}, { authorization: 'Bearer sk-rb-v1-wrong' }, { authorization: API_KEY }]) {
        await assert.rejects(connectWithHeaders(relay.port, API_PATH, headers), (error) => {
          assert.equal(error.statusCode, 401);
          assert.equal(error.headers['www-authenticate'], 'Bearer');
          return true;
        });
      }
      assert.deepEqual(upstream.dialed, []);
    });
  });

  test('answers 404 for a browser outside the key’s workspace', async () => {
    await withRelay(async ({ upstream, relay }) => {
      await assert.rejects(connectWithHeaders(relay.port, '/api/v1/browsers/Bother2/cdp', AUTH), (error) => {
        assert.equal(error.statusCode, 404);
        return true;
      });
      assert.deepEqual(upstream.dialed, []);
    });
  });

  test('answers 404 when the browser no longer exists', async () => {
    await withRelay(
      async ({ upstream, relay }) => {
        await assert.rejects(connectWithHeaders(relay.port, API_PATH, AUTH), (error) => {
          assert.equal(error.statusCode, 404);
          return true;
        });
        assert.deepEqual(upstream.dialed, []);
      },
      { browserExists: async () => ({ data: false }) }
    );
  });

  test('answers 503 when the API key check itself fails', async () => {
    await withRelay(
      async ({ relay }) => {
        await assert.rejects(connectWithHeaders(relay.port, API_PATH, AUTH), (error) => {
          assert.equal(error.statusCode, 503);
          return true;
        });
      },
      { authorizeApiBrowser: async () => ({ error: 'DATABASE_DOWN' }) }
    );
  });

  test(`closes with ${UNREACHABLE_CLOSE_CODE} when no upstream URL can be built`, async () => {
    const relay = await startRelay({ cdpUrlFor: () => null });
    try {
      const socket = await connectWithHeaders(relay.port, API_PATH, AUTH);
      const { code } = await nextClose(socket);
      assert.equal(code, UNREACHABLE_CLOSE_CODE);
    } finally {
      await relay.close();
    }
  });

  test(`closes with ${UNREACHABLE_CLOSE_CODE} when the browser cannot be reached`, async () => {
    const relay = await startRelay({ cdpUrlFor: () => 'ws://127.0.0.1:1/api/v1/browsers/foobar/cdp' });
    try {
      const socket = await connectWithHeaders(relay.port, API_PATH, AUTH);
      const { code } = await nextClose(socket);
      assert.equal(code, UNREACHABLE_CLOSE_CODE);
    } finally {
      await relay.close();
    }
  });
});

describe('handleCdpHandle', () => {
  test('returns the handle from a handle CDP upgrade path, ignoring a query string', () => {
    assert.equal(handleCdpHandle('/cdp/handle/Habc'), 'Habc');
    assert.equal(handleCdpHandle('/cdp/handle/Habc?x=1'), 'Habc');
  });

  test('returns null for any other path', () => {
    for (const path of [
      '/cdp/handle',
      '/cdp/handle/',
      '/cdp/handle/a/b',
      '/cdp/Habc',
      '/api/v1/browsers/Habc/cdp',
      ''
    ]) {
      assert.equal(handleCdpHandle(path), null, `for ${JSON.stringify(path)}`);
    }
  });
});

describe('mountCdpRelay on the handle path', () => {
  const HANDLE = `H${'a'.repeat(32)}`;
  const HANDLE_PATH = `/cdp/handle/${HANDLE}`;
  const GRANT = { handleId: 'hid2345678', userId: 7, workspaceId: 3, browserPublicId: 'Bhandle' };

  // Hands out GRANT, and counts the attempts the relay makes.
  const grantingUse = () => {
    const attempts = [];
    return {
      attempts,
      useBrowserHandle: async ({ handle }) => {
        attempts.push(handle);
        return { data: GRANT };
      }
    };
  };
  const allow = async (params) => ({ data: params.browserPublicId === 'Bhandle' ? UPSTREAM_ID : null });
  // No header, no cookie, no origin: the handle is the only credential.
  const bare = (relay, path = HANDLE_PATH) => connectWithHeaders(relay.port, path, {});

  test('relays to the browser of the handle, without any other credential, and counts one attempt', async () => {
    const { attempts, useBrowserHandle } = grantingUse();
    await withRelay(
      async ({ upstream, relay }) => {
        const socket = await bare(relay);
        socket.terminate();
        assert.deepEqual(upstream.dialed, [`/api/v1/browsers/${UPSTREAM_ID}/cdp`]);
        assert.deepEqual(attempts, [HANDLE]);
      },
      { useBrowserHandle, authorizeHandleBrowser: allow }
    );
  });

  test('checks the permission of the handle’s creator in its workspace', async () => {
    const { useBrowserHandle } = grantingUse();
    const checked = [];
    await withRelay(
      async ({ relay }) => {
        (await bare(relay)).terminate();
        assert.deepEqual(checked, [{ userId: 7, workspaceId: 3, browserPublicId: 'Bhandle' }]);
      },
      {
        useBrowserHandle,
        authorizeHandleBrowser: async (params) => {
          checked.push(params);
          return allow(params);
        }
      }
    );
  });

  test('answers 400, with no database read, for a malformed handle', async () => {
    const { attempts, useBrowserHandle } = grantingUse();
    await withRelay(
      async ({ relay }) => {
        for (const bad of ['Hshort', `x${'a'.repeat(32)}`, `H${'A'.repeat(32)}`, `H${'a'.repeat(33)}`]) {
          await assert.rejects(bare(relay, `/cdp/handle/${bad}`), (error) => error.statusCode === 400);
        }
        assert.deepEqual(attempts, []);
      },
      { useBrowserHandle, authorizeHandleBrowser: allow }
    );
  });

  test('answers 410, and dials nothing, for a handle that is unknown, expired or spent', async () => {
    await withRelay(
      async ({ upstream, relay }) => {
        await assert.rejects(bare(relay), (error) => error.statusCode === 410);
        assert.deepEqual(upstream.dialed, []);
      },
      { useBrowserHandle: async () => ({ data: null }), authorizeHandleBrowser: allow }
    );
  });

  test('answers 403 when the creator no longer belongs to the workspace', async () => {
    const { useBrowserHandle } = grantingUse();
    await withRelay(
      async ({ upstream, relay }) => {
        await assert.rejects(bare(relay), (error) => error.statusCode === 403);
        assert.deepEqual(upstream.dialed, []);
      },
      { useBrowserHandle, authorizeHandleBrowser: async () => ({ error: 'UNAUTHORIZED' }) }
    );
  });

  test('answers 404 when the browser is gone, and 503 when a check fails', async () => {
    const { useBrowserHandle } = grantingUse();
    await withRelay(
      async ({ relay }) => {
        await assert.rejects(bare(relay), (error) => error.statusCode === 404);
      },
      { useBrowserHandle, authorizeHandleBrowser: async () => ({ data: null }) }
    );
    await withRelay(
      async ({ relay }) => {
        await assert.rejects(bare(relay), (error) => error.statusCode === 503);
      },
      { useBrowserHandle, authorizeHandleBrowser: async () => ({ error: 'DATABASE_DOWN' }) }
    );
    await withRelay(
      async ({ relay }) => {
        await assert.rejects(bare(relay), (error) => error.statusCode === 503);
      },
      { useBrowserHandle: async () => ({ error: 'DATABASE_DOWN' }), authorizeHandleBrowser: allow }
    );
  });

  test(`closes an open session with ${REVOKED_CLOSE_CODE} once the creator loses access, without taking another use`, async () => {
    const { attempts, useBrowserHandle } = grantingUse();
    let permitted = true;
    const upstream = await startUpstream();
    const relay = await startRelay({
      cdpUrlFor: upstreamUrlFor(upstream.port),
      useBrowserHandle,
      authorizeHandleBrowser: async (params) => (permitted ? allow(params) : { error: 'UNAUTHORIZED' }),
      sessionCheckInterval: 20
    });
    try {
      const socket = await bare(relay);
      await settle(80);
      assert.equal(socket.readyState, WebSocket.OPEN);
      permitted = false;
      const { code } = await nextClose(socket);
      assert.equal(code, REVOKED_CLOSE_CODE);
      assert.equal(attempts.length, 1);
    } finally {
      await relay.close();
      await upstream.close();
    }
  });
});

// CDP scriptable stub: responders[method] called per matching message; unscripted returns error.
const CDP_ERROR = Symbol('cdpError');
const cdpError = (message) => ({ [CDP_ERROR]: message });

const startCdpStub = (responders) =>
  new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0, perMessageDeflate: false, maxPayload: 0 });
    wss.on('connection', (socket) => {
      socket.on('message', (raw) => {
        const { id, method, params, sessionId } = JSON.parse(raw.toString());
        const responder = responders[method];
        if (!responder) {
          socket.send(JSON.stringify({ id, error: { message: `unscripted method ${method}` } }));
          return;
        }
        const outcome = responder(params);
        if (outcome && typeof outcome === 'object' && CDP_ERROR in outcome) {
          socket.send(JSON.stringify({ id, error: { message: outcome[CDP_ERROR] } }));
          return;
        }
        socket.send(JSON.stringify({ id, sessionId, result: outcome }));
      });
    });
    wss.once('listening', () =>
      resolve({
        port: wss.address().port,
        wss,
        close: () =>
          new Promise((done) => {
            for (const client of wss.clients) {
              client.terminate();
            }
            wss.close(done);
          })
      })
    );
  });

const cdpUrlForPort = (port) => () => `ws://127.0.0.1:${port}/api/v1/browsers/anything/cdp`;

describe('listBrowserPages', () => {
  test('returns the full target info of every page target, in the order Target.getTargets reports them', async () => {
    const stub = await startCdpStub({
      'Target.getTargets': () => ({
        targetInfos: [
          { targetId: 'page1', type: 'page', title: 'Example', url: 'https://example.com/', attached: true },
          { targetId: 'worker1', type: 'service_worker', title: '', url: 'https://example.com/sw.js' },
          { targetId: 'page2', type: 'page', title: 'NPR Text', url: 'https://text.npr.org/', attached: false }
        ]
      })
    });
    try {
      const result = await listBrowserPages({ browserId: 'anything', cdpUrlFor: cdpUrlForPort(stub.port) });
      assert.deepEqual(result, {
        data: [
          { targetId: 'page1', type: 'page', title: 'Example', url: 'https://example.com/', attached: true },
          { targetId: 'page2', type: 'page', title: 'NPR Text', url: 'https://text.npr.org/', attached: false }
        ]
      });
    } finally {
      await stub.close();
    }
  });

  test('returns an empty array when the browser has no page target', async () => {
    const stub = await startCdpStub({
      'Target.getTargets': () => ({ targetInfos: [{ targetId: 'worker1', type: 'service_worker' }] })
    });
    try {
      const result = await listBrowserPages({ browserId: 'anything', cdpUrlFor: cdpUrlForPort(stub.port) });
      assert.deepEqual(result, { data: [] });
    } finally {
      await stub.close();
    }
  });

  test('reports a CDP command error rather than the raw protocol response', async () => {
    const stub = await startCdpStub({ 'Target.getTargets': () => cdpError('Inspected target navigated or closed') });
    try {
      const result = await listBrowserPages({ browserId: 'anything', cdpUrlFor: cdpUrlForPort(stub.port) });
      assert.equal(result.error, 'Inspected target navigated or closed');
    } finally {
      await stub.close();
    }
  });

  test('reports an error when nothing is listening at the resolved URL', async () => {
    const stub = await startCdpStub({});
    const port = stub.port;
    await stub.close();
    const result = await listBrowserPages({ browserId: 'anything', cdpUrlFor: cdpUrlForPort(port) });
    assert.ok(result.error, 'expected a connection failure to be reported as an error');
  });

  test('reports an error rather than dialing when there is no CDP URL', async () => {
    const result = await listBrowserPages({ browserId: 'anything', cdpUrlFor: () => null });
    assert.equal(result.error, 'CDP_URL_UNAVAILABLE');
  });
});

describe('capturePageScreenshot', () => {
  const JPEG_BYTES = Buffer.from('not a real jpeg, just something to round-trip', 'utf8');

  test('attaches to the target matching pageId and returns its JPEG screenshot as a Buffer', async () => {
    const attachedTo = [];
    const formats = [];
    const stub = await startCdpStub({
      'Target.getTargets': () => ({
        targetInfos: [
          { targetId: 'page1', type: 'page' },
          { targetId: 'page2', type: 'page' }
        ]
      }),
      'Target.attachToTarget': (params) => {
        attachedTo.push(params.targetId);
        return { sessionId: 'session1' };
      },
      'Page.captureScreenshot': (params) => {
        formats.push(params.format);
        return { data: JPEG_BYTES.toString('base64') };
      }
    });
    try {
      const result = await capturePageScreenshot({
        browserId: 'anything',
        pageId: 'page2',
        cdpUrlFor: cdpUrlForPort(stub.port)
      });
      assert.equal(result.error, undefined);
      assert.deepEqual(result.data, JPEG_BYTES);
      assert.deepEqual(attachedTo, ['page2']);
      assert.deepEqual(formats, ['jpeg']);
    } finally {
      await stub.close();
    }
  });

  test('reports an error when no page target matches pageId', async () => {
    const stub = await startCdpStub({
      'Target.getTargets': () => ({ targetInfos: [{ targetId: 'page1', type: 'page' }] })
    });
    try {
      const result = await capturePageScreenshot({
        browserId: 'anything',
        pageId: 'page-does-not-exist',
        cdpUrlFor: cdpUrlForPort(stub.port)
      });
      assert.equal(result.error, 'NO_SUCH_PAGE');
    } finally {
      await stub.close();
    }
  });

  test('does not match a non-page target that happens to share the id', async () => {
    const stub = await startCdpStub({
      'Target.getTargets': () => ({ targetInfos: [{ targetId: 'worker1', type: 'service_worker' }] })
    });
    try {
      const result = await capturePageScreenshot({
        browserId: 'anything',
        pageId: 'worker1',
        cdpUrlFor: cdpUrlForPort(stub.port)
      });
      assert.equal(result.error, 'NO_SUCH_PAGE');
    } finally {
      await stub.close();
    }
  });

  test('reports a CDP command error rather than the raw protocol response', async () => {
    const stub = await startCdpStub({
      'Target.getTargets': () => ({ targetInfos: [{ targetId: 'page1', type: 'page' }] }),
      'Target.attachToTarget': () => cdpError('No target with given id found')
    });
    try {
      const result = await capturePageScreenshot({
        browserId: 'anything',
        pageId: 'page1',
        cdpUrlFor: cdpUrlForPort(stub.port)
      });
      assert.equal(result.error, 'No target with given id found');
    } finally {
      await stub.close();
    }
  });

  test('reports an error rather than dialing when there is no CDP URL', async () => {
    const result = await capturePageScreenshot({ browserId: 'anything', pageId: 'page1', cdpUrlFor: () => null });
    assert.equal(result.error, 'CDP_URL_UNAVAILABLE');
  });
});

describe('navigateBrowserToUrl', () => {
  test('attaches to the one page target and navigates it to the given url', async () => {
    const attachedTo = [];
    const navigated = [];
    const stub = await startCdpStub({
      'Target.getTargets': () => ({
        targetInfos: [
          { targetId: 'worker1', type: 'service_worker' },
          { targetId: 'page1', type: 'page' }
        ]
      }),
      'Target.attachToTarget': (params) => {
        attachedTo.push(params.targetId);
        return { sessionId: 'session1' };
      },
      'Page.navigate': (params) => {
        navigated.push(params.url);
        return {};
      }
    });
    try {
      const result = await navigateBrowserToUrl({
        browserId: 'anything',
        url: 'https://google.com',
        cdpUrlFor: cdpUrlForPort(stub.port)
      });
      assert.deepEqual(result, { data: true });
      assert.deepEqual(attachedTo, ['page1']);
      assert.deepEqual(navigated, ['https://google.com']);
    } finally {
      await stub.close();
    }
  });

  test('picks the first page target when the browser has more than one', async () => {
    const attachedTo = [];
    const stub = await startCdpStub({
      'Target.getTargets': () => ({
        targetInfos: [
          { targetId: 'page1', type: 'page' },
          { targetId: 'page2', type: 'page' }
        ]
      }),
      'Target.attachToTarget': (params) => {
        attachedTo.push(params.targetId);
        return { sessionId: 'session1' };
      },
      'Page.navigate': () => ({})
    });
    try {
      await navigateBrowserToUrl({
        browserId: 'anything',
        url: 'https://google.com',
        cdpUrlFor: cdpUrlForPort(stub.port)
      });
      assert.deepEqual(attachedTo, ['page1']);
    } finally {
      await stub.close();
    }
  });

  test('reports an error when the browser has no page target', async () => {
    const stub = await startCdpStub({
      'Target.getTargets': () => ({ targetInfos: [{ targetId: 'worker1', type: 'service_worker' }] })
    });
    try {
      const result = await navigateBrowserToUrl({
        browserId: 'anything',
        url: 'https://google.com',
        cdpUrlFor: cdpUrlForPort(stub.port)
      });
      assert.equal(result.error, 'NO_PAGE_TARGET');
    } finally {
      await stub.close();
    }
  });

  test('reports a CDP command error rather than the raw protocol response', async () => {
    const stub = await startCdpStub({
      'Target.getTargets': () => ({ targetInfos: [{ targetId: 'page1', type: 'page' }] }),
      'Target.attachToTarget': () => cdpError('No target with given id found')
    });
    try {
      const result = await navigateBrowserToUrl({
        browserId: 'anything',
        url: 'https://google.com',
        cdpUrlFor: cdpUrlForPort(stub.port)
      });
      assert.equal(result.error, 'No target with given id found');
    } finally {
      await stub.close();
    }
  });

  test('reports an error when nothing is listening at the resolved URL', async () => {
    const stub = await startCdpStub({});
    const port = stub.port;
    await stub.close();
    const result = await navigateBrowserToUrl({
      browserId: 'anything',
      url: 'https://google.com',
      cdpUrlFor: cdpUrlForPort(port)
    });
    assert.ok(result.error, 'expected a connection failure to be reported as an error');
  });

  test('reports an error rather than dialing when there is no CDP URL', async () => {
    const result = await navigateBrowserToUrl({
      browserId: 'anything',
      url: 'https://google.com',
      cdpUrlFor: () => null
    });
    assert.equal(result.error, 'CDP_URL_UNAVAILABLE');
  });
});

describe('readPageAccessibility', () => {
  test('reads the tree of the first page target, in its own session', async () => {
    const sessions = [];
    const nodes = [{ nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Example' } }];
    const stub = await startCdpStub({
      'Target.getTargets': () => ({
        targetInfos: [
          { targetId: 'worker1', type: 'service_worker' },
          { targetId: 'page1', type: 'page', url: 'https://example.com/', title: 'Example' },
          { targetId: 'page2', type: 'page', url: 'https://example.org/', title: 'Other' }
        ]
      }),
      'Target.attachToTarget': (params) => ({ sessionId: `session-${params.targetId}` }),
      'Accessibility.getFullAXTree': () => ({ nodes })
    });
    stub.wss.on('connection', (socket) =>
      socket.on('message', (raw) => {
        const { method, sessionId } = JSON.parse(raw.toString());
        if (method === 'Accessibility.getFullAXTree') sessions.push(sessionId);
      })
    );
    try {
      const result = await readPageAccessibility({ browserId: 'anything', cdpUrlFor: cdpUrlForPort(stub.port) });
      assert.deepEqual(result, { data: { url: 'https://example.com/', title: 'Example', nodes } });
      assert.deepEqual(sessions, ['session-page1']);
    } finally {
      await stub.close();
    }
  });

  test('reports an error when the browser has no page target', async () => {
    const stub = await startCdpStub({ 'Target.getTargets': () => ({ targetInfos: [] }) });
    try {
      const result = await readPageAccessibility({ browserId: 'anything', cdpUrlFor: cdpUrlForPort(stub.port) });
      assert.equal(result.error, 'NO_PAGE_TARGET');
    } finally {
      await stub.close();
    }
  });

  test('reports an error rather than dialing when there is no CDP URL', async () => {
    const result = await readPageAccessibility({ browserId: 'anything', cdpUrlFor: () => null });
    assert.equal(result.error, 'CDP_URL_UNAVAILABLE');
  });
});

describe('checkCdpConnection', () => {
  test('reports true once the CDP websocket handshake succeeds', async () => {
    const stub = await startCdpStub({});
    try {
      const result = await checkCdpConnection({ browserId: 'anything', cdpUrlFor: cdpUrlForPort(stub.port) });
      assert.deepEqual(result, { data: true });
    } finally {
      await stub.close();
    }
  });

  // No command sent; liveness probe only; caller must close socket.
  test('closes the socket once the handshake has answered the question', async () => {
    const stub = await startCdpStub({});
    try {
      await checkCdpConnection({ browserId: 'anything', cdpUrlFor: cdpUrlForPort(stub.port) });
      assert.ok(await waitUntil(() => stub.wss.clients.size === 0), 'the probe socket should not be left open');
    } finally {
      await stub.close();
    }
  });

  test('reports false when nothing is listening at the resolved URL', async () => {
    const stub = await startCdpStub({});
    const port = stub.port;
    await stub.close();
    const result = await checkCdpConnection({ browserId: 'anything', cdpUrlFor: cdpUrlForPort(port) });
    assert.deepEqual(result, { data: false });
  });

  // Starting/unconfigured = no browser to dial; not worth distinct error.
  test('reports false without dialing when the origin is unconfigured', async () => {
    const result = await checkCdpConnection({ browserId: 'anything', cdpUrlFor: () => null });
    assert.deepEqual(result, { data: false });
  });
});

describe('mountCdpRelay saving the activity of clients', () => {
  test.after(closeDatabase);

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  const watchSaves = async (t, ids = []) => {
    const saves = [];
    t.mock.method(await getDatabase(), 'query', async (_sql, params) => {
      ids.push(params[0]);
      saves.push(params[1]);
      return { rows: [], rowCount: 1 };
    });
    return saves;
  };

  test('saves a connect, saves a message at most once a minute, and saves a close that the client starts', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    const saves = await watchSaves(t);
    const browser = upstreamSocket();
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;
        const send = async () => {
          const received = nextMessage(socket);
          client.send('{"id":1}');
          await received;
          await settle();
        };
        t.mock.timers.setTime(60_999);
        await send();
        assert.deepEqual(saves, [1000]);
        t.mock.timers.setTime(61_000);
        await send();
        assert.deepEqual(saves, [1000, 61_000]);
        t.mock.timers.setTime(62_000);
        const closed = nextClose(client);
        client.close();
        await closed;
        await settle();
        assert.deepEqual(saves, [1000, 61_000, 62_000]);
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  test('saves the row that the API or handle check resolved', async (t) => {
    const ids = [];
    await watchSaves(t, ids);
    const resolved = (browserInstanceId) => async () => ({ data: UPSTREAM_ID, browserInstanceId });
    await withRelay(
      async ({ relay }) => {
        for (const path of ['/api/v1/browsers/Bapi234/cdp', `/cdp/handle/H${'a'.repeat(32)}`]) {
          const client = await connectWithHeaders(relay.port, path, {});
          await settle();
          client.terminate();
          await settle();
        }
      },
      {
        authorizeApiBrowser: resolved(7),
        useBrowserHandle: async () => ({ data: { handleId: 'hid2345678', browserPublicId: 'Bhandle' } }),
        authorizeHandleBrowser: resolved(8)
      }
    );
    assert.deepEqual([...new Set(ids)], [7, 8]);
  });

  test('saves a close that the client starts when the browser stops before the close ends', async (t) => {
    const saves = await watchSaves(t);
    const browser = upstreamSocket();
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;
        const closed = nextClose(client);
        client.close();
        client._socket.pause();
        await settle();
        socket.terminate();
        await settle();
        client._socket.resume();
        await closed;
        await settle();
        assert.equal(saves.length, 2);
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  test('does not save a time for a close that the browser starts', async (t) => {
    const saves = await watchSaves(t);
    const browser = upstreamSocket();
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        const socket = await browser.promise;
        const closed = nextClose(client);
        socket.close();
        await closed;
        await settle();
        assert.equal(saves.length, 1);
      },
      { onUpstreamConnection: browser.onUpstreamConnection }
    );
  });

  test('does not save a time when the server closes a session whose credential stopped working', async (t) => {
    const saves = await watchSaves(t);
    const browser = upstreamSocket();
    let revoked = false;
    await withRelay(
      async ({ connect }) => {
        const client = await connect();
        await browser.promise;
        const closed = nextClose(client);
        revoked = true;
        recheckApiSessions();
        await closed;
        await settle();
        assert.equal(saves.length, 1);
      },
      {
        onUpstreamConnection: browser.onUpstreamConnection,
        authorizeSessionBrowser: async () => (revoked ? { error: 'UNAUTHORIZED' } : { data: UPSTREAM_ID })
      }
    );
  });
});
