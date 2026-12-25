import test from 'node:test';
import assert from 'node:assert/strict';
import { createKeyring, fingerprint, open, seal, SettingsOpenError } from './seal.js';

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);

test('round-trips any JSON value', () => {
  const keyring = createKeyring([A]);
  for (const value of ['smtp-pass', 587, true, ['one', 'two']]) {
    assert.deepEqual(open(keyring, 'x', seal(keyring, 'x', value)), value);
  }
});

test('uses a fresh nonce, so the same value never seals the same way twice', () => {
  const keyring = createKeyring([A]);
  assert.notDeepEqual(seal(keyring, 'x', 'v'), seal(keyring, 'x', 'v'));
});

test('starts with the version and the key id', () => {
  const keyring = createKeyring([A]);
  const sealed = seal(keyring, 'x', 'v');
  assert.equal(sealed[0], 1);
  assert.equal(sealed.subarray(1, 9).toString('hex'), keyring.current.id);
  assert.match(keyring.current.id, /^[0-9a-f]{16}$/);
});

test('a wrong key fails with both key ids, not a bare authentication error', () => {
  const sealed = seal(createKeyring([A]), 'smtp_password', 'v');
  const wrong = createKeyring([B]);
  assert.throws(
    () => open(wrong, 'smtp_password', sealed),
    (error) =>
      error instanceof SettingsOpenError &&
      error.message.includes(createKeyring([A]).current.id) &&
      error.message.includes(wrong.current.id)
  );
});

test('a changed byte fails to open', () => {
  const keyring = createKeyring([A]);
  const sealed = seal(keyring, 'public_origin', 'https://example.com');
  for (const index of [25, sealed.length - 1]) {
    const changed = Buffer.from(sealed);
    changed[index] ^= 1;
    assert.throws(() => open(keyring, 'public_origin', changed), SettingsOpenError);
  }
});

test('a row copied to another name fails to open', () => {
  const keyring = createKeyring([A]);
  const sealed = seal(keyring, 'llm_api_key', 'sk-1');
  assert.throws(() => open(keyring, 'smtp_password', sealed), /changed or copied/);
});

test('a new,old pair opens rows of both keys and seals with the new one', () => {
  const old = createKeyring([B]);
  const pair = createKeyring([A, B]);
  assert.equal(open(pair, 'x', seal(old, 'x', 'from-old')), 'from-old');
  const sealed = seal(pair, 'x', 'from-new');
  assert.equal(open(createKeyring([A]), 'x', sealed), 'from-new');
});

test('a fingerprint is short, stable, and not the value', () => {
  assert.equal(fingerprint('secret'), fingerprint('secret'));
  assert.notEqual(fingerprint('secret'), fingerprint('secret2'));
  assert.match(fingerprint('secret'), /^[0-9a-f]{4}$/);
});
