import test from 'node:test';
import assert from 'node:assert/strict';
import { routes } from './register.js';

const register = (body) =>
  routes.request('/', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });

test('registering more than fits in a client ID gets invalid_client_metadata', async () => {
  const res = await register({ redirect_uris: [`https://gemini.example/${'a'.repeat(2048)}`] });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_client_metadata');
});

test('registering without redirect URIs gets invalid_redirect_uri', async () => {
  const res = await register({ client_name: 'Gemini' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_redirect_uri');
});

test('registering a plain http redirect URI that is not loopback gets invalid_redirect_uri', async () => {
  const res = await register({ redirect_uris: ['http://gemini.example/callback'] });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_redirect_uri');
});

test('registering with a body that is not JSON gets invalid_client_metadata', async () => {
  const res = await routes.request('/', { method: 'POST', body: 'nope' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_client_metadata');
});

test('registering drops control characters from the name', async () => {
  const res = await register({
    client_name: 'Gem\u0000ini\n\u009f',
    redirect_uris: ['https://gemini.example/callback']
  });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).client_name, 'Gemini');
});

test('registering with a name of only control characters gets the default one', async () => {
  const res = await register({ client_name: '\u0000\u0007', redirect_uris: ['https://gemini.example/callback'] });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).client_name, 'Unknown MCP client');
});
