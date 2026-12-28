import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';

const { describe } = test;

const { mountCdpRelay, hasCdpClient, GOING_AWAY_CLOSE_CODE } = await import('./cdp.js');

const API_KEY = 'sk-rb-v1-test';
const BROWSER_ID = 'Bgoaway2';
const CDP_PATH = `/api/v1/browsers/${BROWSER_ID}/cdp`;
const GO_AWAY_LIMIT_MS = 1000;

const startEchoBrowser = () =>
  new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    wss.on('connection', (socket) => socket.on('message', (data) => socket.send(data)));
    wss.once('listening', () =>
      resolve({
        url: `ws://127.0.0.1:${wss.address().port}/cdp`,
        close: () =>
          new Promise((done) => {
            for (const client of wss.clients) client.terminate();
            wss.close(done);
          })
      })
    );
  });

const startApp = async () => {
  const browser = await startEchoBrowser();
  const server = http.createServer((req, res) => res.end('ok'));
  const relay = mountCdpRelay({
    server,
    cdpUrlFor: () => browser.url,
    browserExists: async () => ({ data: true }),
    authorizeApiBrowser: async ({ authorization, publicId }) =>
      authorization === `Bearer ${API_KEY}` && publicId === BROWSER_ID
        ? { data: 'br-goaway' }
        : { error: 'UNAUTHORIZED' }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    relay,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await relay.close();
      await browser.close();
    }
  };
};

const openSession = (port) =>
  new Promise((resolve, reject) => {
    const client = new WebSocket(`ws://127.0.0.1:${port}${CDP_PATH}`, {
      headers: { authorization: `Bearer ${API_KEY}` }
    });
    const closed = new Promise((done) =>
      client.once('close', (code, reason) => done({ code, reason: String(reason) }))
    );
    client.once('open', () => resolve({ client, closed }));
    client.once('error', reject);
  });

const withApp = async (run) => {
  const app = await startApp();
  try {
    await run(app);
  } finally {
    await app.close();
  }
};

test('hasCdpClient follows the open sessions of a browser', async () => {
  await withApp(async ({ port }) => {
    assert.equal(hasCdpClient('br-goaway'), false);
    const first = await openSession(port);
    const second = await openSession(port);
    first.client.close();
    await first.closed;
    assert.equal(hasCdpClient('br-goaway'), true);
    second.client.close();
    await second.closed;
    const deadline = Date.now() + 2000;
    while (hasCdpClient('br-goaway') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(hasCdpClient('br-goaway'), false);
  });
});

describe('goAway', () => {
  test('ends at once when no session is open', async () => {
    await withApp(async ({ relay }) => {
      const startedAt = Date.now();
      await relay.goAway();
      assert.ok(Date.now() - startedAt < GO_AWAY_LIMIT_MS, 'must not wait for the limit');
    });
  });

  test(`closes every open session with ${GOING_AWAY_CLOSE_CODE}, so clients know to reconnect`, async () => {
    await withApp(async ({ port, relay }) => {
      const sessions = await Promise.all([openSession(port), openSession(port)]);

      await relay.goAway();

      for (const { client, closed } of sessions) {
        assert.deepEqual(await closed, { code: GOING_AWAY_CLOSE_CODE, reason: 'Server restarting' });
        assert.equal(client.readyState, WebSocket.CLOSED);
      }
    });
  });

  test('gives up on a client that never answers the close', async () => {
    await withApp(async ({ port, relay }) => {
      const { client } = await openSession(port);
      client.pause();
      client._socket.pause();

      const startedAt = Date.now();
      await relay.goAway();
      const elapsed = Date.now() - startedAt;

      assert.ok(elapsed >= GO_AWAY_LIMIT_MS - 50, `returned after ${elapsed} ms, before the limit`);
      assert.ok(elapsed < GO_AWAY_LIMIT_MS * 2, `waited ${elapsed} ms, past the limit`);
      client.terminate();
    });
  });
});
