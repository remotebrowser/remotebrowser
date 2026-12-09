import test from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';

const { createBrowserMonitor } = await import('./monitor.js');
const { consola } = await import('consola/basic');
consola.level = -999;

// A minimal CDP endpoint that answers the monitor's check.
const startCdpStub = () =>
  new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0, perMessageDeflate: false, maxPayload: 0 });
    wss.on('connection', (socket) => {
      socket.on('message', (raw) => {
        let message;
        try {
          message = JSON.parse(raw.toString());
        } catch {
          return;
        }
        const { id, method } = message;
        if (method === 'Browser.getVersion') {
          socket.send(JSON.stringify({ id, result: { product: 'Chrome/1.0' } }));
        } else {
          socket.send(JSON.stringify({ id, error: { message: `unscripted method ${method}` } }));
        }
      });
    });
    wss.once('listening', () =>
      resolve({
        url: `ws://127.0.0.1:${wss.address().port}/cdp`,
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

const waitFor = async (predicate, { timeoutMs = 3000 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
};

test('a monitor reports ready once the browser answers', async () => {
  const stub = await startCdpStub();
  const statuses = [];
  const monitor = createBrowserMonitor({
    internalBrowserId: 'br-1',
    cdpUrl: stub.url,
    onStatus: (status) => statuses.push(status.state)
  });
  try {
    assert.ok(await waitFor(() => statuses.includes('ready')));
  } finally {
    await monitor.stop();
    await stub.close();
  }
});

test('a monitor reports a disconnect and exits when the browser connection drops', async () => {
  const stub = await startCdpStub();
  const statuses = [];
  let exited = false;
  const monitor = createBrowserMonitor({
    internalBrowserId: 'br-1',
    cdpUrl: stub.url,
    onStatus: (status) => statuses.push(status.state),
    onExit: () => {
      exited = true;
    }
  });
  try {
    assert.ok(await waitFor(() => statuses.includes('ready')));
    await stub.close();
    assert.ok(await waitFor(() => statuses.includes('disconnected') && exited));
  } finally {
    await monitor.stop();
  }
});

test('stop() lets the worker exit on its own and is safe to call twice', async () => {
  const stub = await startCdpStub();
  const statuses = [];
  let exits = 0;
  const monitor = createBrowserMonitor({
    internalBrowserId: 'br-1',
    cdpUrl: stub.url,
    onStatus: (status) => statuses.push(status.state),
    onExit: () => {
      exits += 1;
    }
  });
  try {
    assert.ok(await waitFor(() => statuses.includes('ready')));
    const started = Date.now();
    await Promise.all([monitor.stop(), monitor.stop()]);
    assert.ok(Date.now() - started < 1500, 'a graceful stop does not wait for the terminate fallback');
    assert.ok(await waitFor(() => exits === 1));
    // The socket closing because we asked must not count as a disconnect.
    assert.ok(!statuses.includes('disconnected'));
  } finally {
    await stub.close();
  }
});

test('stop() before the worker is connected still ends it', async () => {
  const stub = await startCdpStub();
  const monitor = createBrowserMonitor({
    internalBrowserId: 'br-1',
    cdpUrl: stub.url
  });
  try {
    await monitor.stop();
    await monitor.stop();
  } finally {
    await stub.close();
  }
});
