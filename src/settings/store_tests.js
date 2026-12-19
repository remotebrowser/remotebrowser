import test from 'node:test';
import assert from 'node:assert/strict';
import { getDatabase } from '../db/database.js';
import { createKeyring } from './seal.js';
import {
  auditReveal,
  insertMissingSetting,
  loadSettings,
  rekeySettings,
  setSetting,
  settingsVersion,
  unsetSetting
} from './store.js';

const keyring = createKeyring(['k'.repeat(32)]);

const auditRows = async () =>
  (await (await getDatabase()).query('SELECT name, action, actor, detail FROM settings_audit ORDER BY id')).rows;

test('a set saves a sealed row that loads back', async () => {
  const database = await getDatabase();
  assert.deepEqual(await setSetting(database, keyring, 'smtp_port', '465'), { value: 465 });
  const { rows } = await database.query('SELECT sealed, key_id FROM settings WHERE name = $1', ['smtp_port']);
  assert.equal(rows[0].key_id, keyring.current.id);
  assert.ok(!Buffer.from(rows[0].sealed).toString('latin1').includes('465'));
  const loaded = await loadSettings(database, keyring);
  assert.deepEqual(loaded.values, { smtp_port: 465 });
  assert.equal(loaded.meta.smtp_port.keyId, keyring.current.id);
});

test('validation errors name the setting, as the boot does', async () => {
  const database = await getDatabase();
  assert.deepEqual(await setSetting(database, keyring, 'smtp_port', 'abc'), {
    error: 'smtp_port must be a port number between 1 and 65535, e.g. 587'
  });
  assert.deepEqual(await setSetting(database, keyring, 'nope', 'x'), { error: 'Unknown setting: nope' });
  assert.match((await setSetting(database, keyring, 'smtp_host', '')).error, /configure unset smtp_host/);
  assert.deepEqual(await auditRows(), []);
});

test('production rules apply to a set in production only', async () => {
  const database = await getDatabase();
  assert.deepEqual(await setSetting(database, keyring, 'public_origin', 'http://x.test', { isProduction: true }), {
    error: 'public_origin must be an https origin with no trailing path, e.g. https://example.com'
  });
  assert.deepEqual(await setSetting(database, keyring, 'public_origin', 'http://x.test'), { value: 'http://x.test' });
});

test('every write appends exactly one audit row, and secrets never appear in it', async () => {
  const database = await getDatabase();
  await setSetting(database, keyring, 'smtp_host', 'smtp.example.com');
  await setSetting(database, keyring, 'smtp_password', 'hunter2-very-secret');
  await insertMissingSetting(database, keyring, 'resource_hmac_secret', 'also-very-secret');
  await unsetSetting(database, 'smtp_host');
  await auditReveal(database, 'smtp_password');
  const rows = await auditRows();
  assert.deepEqual(
    rows.map((row) => [row.name, row.action, row.actor]),
    [
      ['smtp_host', 'set', 'cli'],
      ['smtp_password', 'set', 'cli'],
      ['resource_hmac_secret', 'generate', 'boot'],
      ['smtp_host', 'unset', 'cli'],
      ['smtp_password', 'reveal', 'cli']
    ]
  );
  assert.equal(rows[0].detail, '"smtp.example.com"');
  const all = JSON.stringify(rows);
  assert.ok(!all.includes('hunter2') && !all.includes('also-very-secret'));
});

test('an unset of a missing row writes nothing', async () => {
  const database = await getDatabase();
  assert.equal(await unsetSetting(database, 'smtp_host'), false);
  assert.deepEqual(await auditRows(), []);
});

test('insertMissingSetting writes only the first value', async () => {
  const database = await getDatabase();
  assert.equal(await insertMissingSetting(database, keyring, 'resource_hmac_secret', 'first'), true);
  assert.equal(await insertMissingSetting(database, keyring, 'resource_hmac_secret', 'second'), false);
  assert.equal((await loadSettings(database, keyring)).values.resource_hmac_secret, 'first');
  assert.equal((await auditRows()).length, 1);
});

test('the version moves on every write, unset included', async () => {
  const database = await getDatabase();
  const start = await settingsVersion(database);
  await setSetting(database, keyring, 'smtp_host', 'a');
  const afterSet = await settingsVersion(database);
  await unsetSetting(database, 'smtp_host');
  assert.ok(afterSet > start);
  assert.ok((await settingsVersion(database)) > afterSet);
});

test('rekey seals old rows with the new key, and the old key can then go', async () => {
  const database = await getDatabase();
  const old = createKeyring(['o'.repeat(32)]);
  await setSetting(database, old, 'smtp_host', 'smtp.example.com');
  await setSetting(database, old, 'smtp_password', 'pw');
  const pair = createKeyring(['n'.repeat(32), 'o'.repeat(32)]);
  assert.deepEqual(await rekeySettings(database, pair), ['smtp_host', 'smtp_password']);
  assert.deepEqual(await rekeySettings(database, pair), []);
  const loaded = await loadSettings(database, createKeyring(['n'.repeat(32)]));
  assert.deepEqual(loaded.values, { smtp_host: 'smtp.example.com', smtp_password: 'pw' });
  assert.ok((await auditRows()).some((row) => row.action === 'rekey'));
});

test('rows of names this release does not know are ignored', async () => {
  const database = await getDatabase();
  const { seal } = await import('./seal.js');
  await database.query('INSERT INTO settings (name, sealed, key_id, updated_at) VALUES ($1, $2, $3, $4)', [
    'from_a_newer_release',
    seal(keyring, 'from_a_newer_release', 1),
    keyring.current.id,
    Date.now()
  ]);
  const loaded = await loadSettings(database, keyring);
  assert.deepEqual(loaded.unknown, ['from_a_newer_release']);
  assert.deepEqual(loaded.values, {});
});
