import test from 'node:test';
import assert from 'node:assert/strict';
import { isFetchableClientId } from './client.js';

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
