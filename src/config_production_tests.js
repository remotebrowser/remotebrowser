import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildBootstrap } from './bootstrap.js';
import { buildConfig } from './config.js';
import { readEnvSettings } from './settings/env.js';

const { describe } = test;
const __dirname = fileURLToPath(new URL('.', import.meta.url));

const BASE_ENV = {
  NODE_ENV: 'production',
  SESSION_SECRET: 'x'.repeat(32),
  RESOURCE_HMAC_SECRET: 'y'.repeat(32),
  PUBLIC_ORIGIN: 'https://example.com',
  SIGNIN_SENDER_EMAIL: 'login@example.com',
  DATABASE_URL: 'postgres://user:pass@localhost:5432/test',
  SMTP_HOST: 'smtp.example.com',
  SMTP_USER: 'smtp-user',
  SMTP_PASSWORD: 'smtp-pass',
  DATABASE_SETTINGS_SECRET: 's'.repeat(32)
};

// Every message that would stop the boot, from the bootstrap and the settings.
const errorsFor = (overrides) => {
  const env = { ...BASE_ENV, ...overrides };
  const { bootstrap, errors: bootstrapErrors } = buildBootstrap(env);
  const { values, errors } = readEnvSettings(env);
  const built = buildConfig(bootstrap, values, { source: 'env' });
  return [...bootstrapErrors, ...errors.map((e) => e.message), ...built.errors.map((e) => e.message)];
};

describe('production', () => {
  test('starts with every required setting', () => {
    assert.deepEqual(errorsFor({}), []);
  });

  test('refuses to start without DATABASE_SETTINGS_SECRET, and says how to make one', () => {
    assert.deepEqual(errorsFor({ DATABASE_SETTINGS_SECRET: '' }), [
      'Missing required environment variable(s): DATABASE_SETTINGS_SECRET. Generate one with: openssl rand -base64 48'
    ]);
  });

  test('refuses a DATABASE_SETTINGS_SECRET under 32 bytes, in either half of a pair', () => {
    for (const secret of ['s'.repeat(31), `${'s'.repeat(32)},${'t'.repeat(31)}`]) {
      assert.match(errorsFor({ DATABASE_SETTINGS_SECRET: secret })[0], /must be at least 32 bytes/);
    }
    assert.deepEqual(errorsFor({ DATABASE_SETTINGS_SECRET: `${'s'.repeat(32)},${'t'.repeat(32)}` }), []);
  });

  test('keeps a new,old pair of settings secrets in order', () => {
    const { settingsSecrets } = buildBootstrap({ ...BASE_ENV, DATABASE_SETTINGS_SECRET: 'new-secret,old-secret' });
    assert.deepEqual(settingsSecrets, ['new-secret', 'old-secret']);
  });

  for (const name of [
    'SESSION_SECRET',
    'RESOURCE_HMAC_SECRET',
    'PUBLIC_ORIGIN',
    'SIGNIN_SENDER_EMAIL',
    'SMTP_HOST',
    'SMTP_USER',
    'SMTP_PASSWORD',
    'DATABASE_URL'
  ]) {
    test(`refuses to start without ${name}`, () => {
      assert.deepEqual(errorsFor({ [name]: '' }), [`Missing required environment variable(s): ${name}`]);
    });
  }

  test('lists each missing variable on its own line, never as a comma-joined list', () => {
    assert.deepEqual(errorsFor({ RESOURCE_HMAC_SECRET: '', DATABASE_URL: '' }), [
      'Missing required environment variable(s): DATABASE_URL',
      'Missing required environment variable(s): RESOURCE_HMAC_SECRET'
    ]);
  });

  test('refuses a blank SESSION_SECRET as missing', () => {
    assert.deepEqual(errorsFor({ SESSION_SECRET: '   ' }), [
      'Missing required environment variable(s): SESSION_SECRET'
    ]);
  });

  test('refuses secrets under 32 bytes, and starts with exactly 32', () => {
    assert.deepEqual(errorsFor({ RESOURCE_HMAC_SECRET: 'x'.repeat(31) }), [
      'RESOURCE_HMAC_SECRET must be at least 32 bytes in production'
    ]);
    assert.deepEqual(errorsFor({ SESSION_SECRET: 'x'.repeat(31) }), [
      'SESSION_SECRET must be at least 32 bytes in production'
    ]);
    assert.deepEqual(errorsFor({ SESSION_SECRET: `${'x'.repeat(32)},${'y'.repeat(31)}` }), [
      'SESSION_SECRET must be at least 32 bytes in production'
    ]);
    assert.deepEqual(errorsFor({ SESSION_SECRET: `${'x'.repeat(32)},${'y'.repeat(32)}` }), []);
  });

  test('refuses a PUBLIC_ORIGIN that is not a bare https origin', () => {
    for (const value of ['http://example.com', 'https://example.com/app', 'example.com', 'https://example.com?a=1']) {
      assert.deepEqual(
        errorsFor({ PUBLIC_ORIGIN: value }),
        ['PUBLIC_ORIGIN must be an https origin with no trailing path, e.g. https://example.com'],
        value
      );
    }
  });

  test('refuses SECURE_COOKIES=false', () => {
    assert.deepEqual(errorsFor({ SECURE_COOKIES: 'false' }), [
      'SECURE_COOKIES cannot be false when NODE_ENV=production'
    ]);
  });

  test('refuses a DATABASE_URL that is not a postgres connection string', () => {
    assert.match(
      errorsFor({ DATABASE_URL: 'mysql://user:pass@localhost/db' })[0],
      /DATABASE_URL must be a postgres connection string/
    );
    for (const url of ['postgres://user:pass@localhost:5432/db', 'postgresql://user:pass@localhost:5432/db']) {
      assert.deepEqual(errorsFor({ DATABASE_URL: url }), [], url);
    }
  });

  test('defaults to a relaxed TLS check, since most hosts use a managed certificate', () => {
    assert.deepEqual(buildBootstrap(BASE_ENV).bootstrap.databaseSsl, { rejectUnauthorized: false });
    assert.equal(buildBootstrap({ ...BASE_ENV, DATABASE_SSL_MODE: 'disable' }).bootstrap.databaseSsl, undefined);
  });

  test('always marks cookies Secure', () => {
    const { bootstrap } = buildBootstrap(BASE_ENV);
    assert.equal(buildConfig(bootstrap, readEnvSettings(BASE_ENV).values).config.secureCookies, true);
  });

  test('exits at import, printing each problem', () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./config.js')"], {
      cwd: __dirname,
      env: { ...process.env, ...BASE_ENV, SMTP_HOST: '', SMTP_PORT: 'abc' }
    });
    assert.equal(result.status, 1);
    const stderr = result.stderr.toString();
    assert.match(stderr, /Missing required environment variable\(s\): SMTP_HOST/);
    assert.match(stderr, /SMTP_PORT must be a port number/);
  });
});
