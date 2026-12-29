import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  fetchClientMetadata,
  fetchText,
  fetcher,
  isFetchableClientId,
  isPublicAddress,
  publicOnlyLookup
} from './client.js';

test('a client ID must be an https URL with a public name', () => {
  assert.equal(isFetchableClientId('https://client.example/oauth/client.json'), true);
  assert.equal(isFetchableClientId('http://client.example/oauth/client.json'), false);
  assert.equal(isFetchableClientId('https://10.0.0.1/client.json'), false);
  assert.equal(isFetchableClientId('https://intranet/client.json'), false);
});

test('outside production a loopback http client ID is allowed, so tests can serve their own client', () => {
  assert.equal(isFetchableClientId('http://localhost:4000/client.json', { isProduction: false }), true);
  assert.equal(isFetchableClientId('http://127.0.0.1:4000/client.json', { isProduction: false }), true);
  assert.equal(isFetchableClientId('http://client.example/client.json', { isProduction: false }), false);
  assert.equal(isFetchableClientId('http://localhost:4000/', { isProduction: false }), false);
});

test('in production a loopback client ID is refused', () => {
  assert.equal(isFetchableClientId('http://localhost:4000/client.json', { isProduction: true }), false);
  assert.equal(isFetchableClientId('http://127.0.0.1:4000/client.json', { isProduction: true }), false);
});

test('only public addresses may be fetched', () => {
  for (const address of ['93.184.216.34', '2606:2800:220:1::1']) assert.equal(isPublicAddress(address), true, address);
  for (const address of [
    '127.0.0.1',
    '10.1.2.3',
    '172.20.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.65.208.68',
    '0.0.0.0',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '64:ff9b::a00:1',
    '2002:a00:1::1',
    'fd00::1',
    'fe80::1',
    'not-an-ip'
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
});

const resolvingTo =
  (...addresses) =>
  (_hostname, _options, callback) =>
    callback(
      null,
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
    );

const lookupWith = (resolve, options = {}) =>
  new Promise((done) => publicOnlyLookup(resolve)('client.example', options, (...result) => done(result)));

test('the lookup refuses a name if any of its addresses is private', async () => {
  const [err] = await lookupWith(resolvingTo('93.184.216.34', '10.0.0.1'));
  assert.equal(err.code, 'EBLOCKED');
});

test('the lookup passes public addresses on, in either callback form', async () => {
  assert.deepEqual(await lookupWith(resolvingTo('93.184.216.34')), [null, '93.184.216.34', 4]);
  const [err, all] = await lookupWith(resolvingTo('93.184.216.34'), { all: true });
  assert.equal(err, null);
  assert.deepEqual(all, [{ address: '93.184.216.34', family: 4 }]);
});

test('a client ID whose name resolves to a private address is never fetched', async () => {
  let connected = false;
  const server = http.createServer((_req, res) => {
    connected = true;
    res.end('{}');
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  try {
    await assert.rejects(
      fetchText(`http://client.example:${port}/client.json`, { lookup: publicOnlyLookup(resolvingTo('127.0.0.1')) }),
      { code: 'EBLOCKED' }
    );
    assert.equal(connected, false);
  } finally {
    server.close();
  }
});

const serve = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${server.address().port}/client.json`, close: () => server.close() };
};

test('a loopback client ID is read outside production', async () => {
  const server = await serve((_req, res) => res.end('{"ok":true}'));
  try {
    assert.equal(await fetchText(server.url, { isProduction: false }), '{"ok":true}');
  } finally {
    server.close();
  }
});

test('control characters are dropped from the client name', async () => {
  const server = await serve((req, res) =>
    res.end(
      JSON.stringify({
        client_id: `http://${req.headers.host}${req.url}`,
        client_name: 'Claude\u0000 Code\n',
        redirect_uris: ['http://localhost/callback']
      })
    )
  );
  try {
    const metadata = await fetchClientMetadata(server.url);
    assert.equal(metadata.data.clientName, 'Claude Code');
  } finally {
    server.close();
  }
});

test('a redirect is not followed', async () => {
  const server = await serve((_req, res) => {
    res.writeHead(302, { location: 'http://169.254.169.254/' });
    res.end();
  });
  try {
    await assert.rejects(fetchText(server.url, { isProduction: false }), /status 302/);
  } finally {
    server.close();
  }
});

test('a large body is cut off while it streams', async () => {
  const server = await serve((_req, res) => {
    res.write('x'.repeat(4096));
    res.write('x'.repeat(4096));
    // Never ends, so only the size limit can stop the read.
  });
  try {
    await assert.rejects(fetchText(server.url, { isProduction: false }), /too large/);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('every metadata failure gives the same message', async () => {
  const clientId = 'https://client.example/client.json';
  for (const body of ['not json', '{"client_id":"https://other.example/x"}', `{"client_id":"${clientId}"}`]) {
    mock.method(fetcher, 'text', async () => body);
    assert.deepEqual(await fetchClientMetadata(clientId), { error: 'Unable to read the client metadata.' });
    mock.restoreAll();
  }
});
