import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { WebSocket, WebSocketServer } from 'ws';

// Uses the real key, handle and database checks, unlike cdp_tests.js, so a
// move is seen to end what the personal credentials opened.
process.env.PGLITE_DATA_DIR = 'memory://';

const { mountCdpRelay, REVOKED_CLOSE_CODE } = await import('./cdp.js');
const { sign } = await import('./auth/signing.js');
const { createSessionCookie } = await import('./auth/session.js');
const { routes } = await import('./routes/browsers/move.js');
const { createApiKey } = await import('./models/apikeys.js');
const { createBrowserHandle } = await import('./models/browser-handles.js');
const { findOrCreateUser } = await import('./models/users.js');
const { ensurePersonalWorkspace, createWorkspace, createCollaborator } = await import('./models/workspaces.js');
const { launchBrowserInstance, recordProvisionedBrowser, updateBrowserInstanceStatus } =
  await import('./models/browsers.js');
const { closeDatabase } = await import('./db/database.js');

consola.level = -999;
test.afterEach(async () => closeDatabase());

const INTERNAL_ID = 'Qmove2345';

const startUpstream = () =>
  new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0, perMessageDeflate: false });
    wss.once('listening', () =>
      resolve({
        port: wss.address().port,
        close: () =>
          new Promise((done) => {
            for (const client of wss.clients) client.terminate();
            wss.close(done);
          })
      })
    );
  });

const startRelay = (upstreamPort) =>
  new Promise((resolve) => {
    const server = http.createServer((_req, res) => res.writeHead(426).end());
    const relay = mountCdpRelay({
      server,
      cdpUrlFor: () => `ws://127.0.0.1:${upstreamPort}/`,
      browserExists: async () => ({ data: true })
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

const connect = (port, path, headers = {}) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { perMessageDeflate: false, headers });
    socket.once('open', () => resolve(socket));
    socket.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { statusCode: res.statusCode }));
    });
    socket.once('error', reject);
  });

const nextClose = (socket) => new Promise((resolve) => socket.once('close', (code) => resolve(code)));

const CSRF_ID = 'a'.repeat(32);
const makeCsrfToken = () => {
  const expires = Date.now() + 15 * 60 * 1000;
  return `${expires}.${sign(`csrf.${CSRF_ID}.${expires}`)}`;
};

test('a move closes the CDP sessions opened with the personal API key and browser links', async () => {
  const email = 'mover@example.com';
  const user = await findOrCreateUser({ email });
  const userId = user.data.id;
  const personalId = (await ensurePersonalWorkspace({ userId, email, personalWorkspaceId: null })).data.workspaceId;
  const sharedId = (await createWorkspace({ name: 'Team', ownerId: userId })).data.workspaceId;
  await createCollaborator({ workspaceId: sharedId, userId, email, role: 'User', workspaceName: 'Team' });
  const launched = await launchBrowserInstance({ workspaceId: personalId, userId, browserName: 'calm-otter' });
  const { browserInstanceId, publicId } = launched.data;
  await recordProvisionedBrowser({
    workspaceId: personalId,
    browserInstanceId,
    internalBrowserId: INTERNAL_ID,
    userId
  });
  await updateBrowserInstanceStatus({ workspaceId: personalId, browserInstanceId, toStatus: 'running' });
  const personalKey = (await createApiKey({ workspaceId: personalId, userId, name: 'p', expiration: '1d' })).data
    .apiKey;
  const sharedKey = (await createApiKey({ workspaceId: sharedId, userId, name: 's', expiration: '1d' })).data.apiKey;
  const handle = (await createBrowserHandle({ browserInstanceId, workspaceId: personalId, userId, usageCount: 2 })).data
    .handle;

  const upstream = await startUpstream();
  const relay = await startRelay(upstream.port);
  const apiPath = `/api/v1/browsers/${publicId}/cdp`;
  try {
    const viaKey = await connect(relay.port, apiPath, { authorization: `Bearer ${personalKey}` });
    const viaHandle = await connect(relay.port, `/cdp/handle/${handle}`);
    const keyClosed = nextClose(viaKey);
    const handleClosed = nextClose(viaHandle);

    const app = new Hono();
    app.route('/browsers', routes);
    const cookie = createSessionCookie({ publicId: user.data.publicId, email, issuedAt: Date.now() });
    const res = await app.request('/browsers/move', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'cookie': `session=${cookie}; csrf_id=${CSRF_ID}`
      },
      body: new URLSearchParams({ csrf: makeCsrfToken(), target: String(sharedId), browsers: publicId }).toString()
    });
    assert.equal(res.status, 303);

    assert.equal(await keyClosed, REVOKED_CLOSE_CODE);
    assert.equal(await handleClosed, REVOKED_CLOSE_CODE);
    await assert.rejects(connect(relay.port, apiPath, { authorization: `Bearer ${personalKey}` }), (error) => {
      assert.equal(error.statusCode, 404);
      return true;
    });
    const viaShared = await connect(relay.port, apiPath, { authorization: `Bearer ${sharedKey}` });
    viaShared.terminate();
  } finally {
    await relay.close();
    await upstream.close();
  }
});
