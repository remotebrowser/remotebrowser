import test from 'node:test';
import assert from 'node:assert/strict';
import { buildBootstrap } from './bootstrap.js';
import { buildConfig } from './config.js';
import { readEnvSettings } from './settings/env.js';

const { describe } = test;

// The way config.js reads settings from env, without its exit on error.
const configFromEnv = (env) => {
  const { bootstrap } = buildBootstrap(env);
  const { values, errors } = readEnvSettings(env);
  const built = buildConfig(bootstrap, values, { source: 'env' });
  return { config: built.config, errors: [...errors, ...built.errors].map((error) => error.message) };
};

describe('development', () => {
  test('defaults to loopback and allows dummy secrets there', () => {
    const { config, errors } = configFromEnv({ NODE_ENV: 'development' });
    assert.deepEqual(errors, []);
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.sessionSecret.toString(), 'dummy-session-secret');
    assert.equal(config.resourceHmacSecret.toString(), 'dummy-resource-hmac-secret');
  });

  test('allows non-loopback binds with dummy secrets and no fixed origin', () => {
    const { config, errors } = configFromEnv({ NODE_ENV: 'development', HOST: '0.0.0.0' });
    assert.deepEqual(errors, []);
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.publicOrigin, null);
  });

  test('allows a custom PGlite data directory', () => {
    assert.equal(
      configFromEnv({ PGLITE_DATA_DIR: '/tmp/remotebrowser-pglite' }).config.pgliteDataDir,
      '/tmp/remotebrowser-pglite'
    );
  });

  test('marks cookies Secure only when asked', () => {
    assert.equal(configFromEnv({}).config.secureCookies, false);
    assert.equal(configFromEnv({ SECURE_COOKIES: 'true' }).config.secureCookies, true);
  });
});

describe('sessionSecret', () => {
  const readSessionSecrets = (SESSION_SECRET) => {
    const { config } = configFromEnv({ SESSION_SECRET });
    return [config.sessionSecret.toString(), config.previousSessionSecret && config.previousSessionSecret.toString()];
  };

  test('uses a dummy secret and no previous secret when SESSION_SECRET is unset', () => {
    assert.deepEqual(readSessionSecrets(''), ['dummy-session-secret', null]);
  });

  test('uses the first secret and null when there is no previous secret', () => {
    assert.deepEqual(readSessionSecrets('alpha'), ['alpha', null]);
  });

  test('uses the first secret as sessionSecret and the second as previousSessionSecret', () => {
    assert.deepEqual(readSessionSecrets('alpha,beta'), ['alpha', 'beta']);
  });

  test('trims whitespace around each secret', () => {
    assert.deepEqual(readSessionSecrets('  alpha , beta  '), ['alpha', 'beta']);
  });

  test('ignores empty entries within the list', () => {
    assert.deepEqual(readSessionSecrets('alpha,,,beta'), ['alpha', 'beta']);
  });

  test('ignores secrets beyond the first two', () => {
    assert.deepEqual(readSessionSecrets('alpha,beta,gamma'), ['alpha', 'beta']);
  });
});

describe('databaseUrl', () => {
  test('is null outside production when unset', () => {
    const { config } = configFromEnv({ NODE_ENV: 'development' });
    assert.equal(config.databaseUrl, null);
    assert.equal(config.databaseSsl, undefined);
  });
});

describe('signinSenderEmail', () => {
  test('uses SIGNIN_SENDER_EMAIL verbatim, independent of PUBLIC_ORIGIN', () => {
    const { config } = configFromEnv({
      PUBLIC_ORIGIN: 'https://example.com',
      SIGNIN_SENDER_EMAIL: 'login@mail.example.net'
    });
    assert.equal(config.signinSenderEmail, 'login@mail.example.net');
  });

  test('is null outside production when SIGNIN_SENDER_EMAIL is unset', () => {
    assert.equal(configFromEnv({ NODE_ENV: 'development' }).config.signinSenderEmail, null);
  });
});

describe('smtp', () => {
  const readSmtp = (env) => {
    const { config } = configFromEnv(env);
    return [config.smtpHost, config.smtpPort, config.smtpUser, config.mailConfigured];
  };

  test('reads the host, user, and password', () => {
    assert.deepEqual(readSmtp({ SMTP_HOST: 'mail.example.net', SMTP_USER: 'bot', SMTP_PASSWORD: 'secret' }), [
      'mail.example.net',
      587,
      'bot',
      true
    ]);
  });

  test('honors SMTP_PORT when set', () => {
    assert.equal(readSmtp({ SMTP_PORT: '465' })[1], 465);
  });

  test('is not configured when the SMTP settings are unset', () => {
    assert.deepEqual(readSmtp({ NODE_ENV: 'development' }), [null, 587, null, false]);
  });

  test('refuses an invalid SMTP_PORT in any environment', () => {
    for (const value of ['abc', '0', '70000']) {
      assert.deepEqual(configFromEnv({ SMTP_PORT: value }).errors, [
        'SMTP_PORT must be a port number between 1 and 65535, e.g. 587'
      ]);
    }
  });
});

describe('trustedProxyHops', () => {
  // Trusting X-Forwarded-For must be opt-in, or any client could pick its own address.
  test('defaults to 0 when unset', () => {
    assert.equal(configFromEnv({ TRUSTED_PROXY_HOPS: '' }).config.trustedProxyHops, 0);
  });

  test('honors TRUSTED_PROXY_HOPS when set', () => {
    assert.equal(configFromEnv({ TRUSTED_PROXY_HOPS: '1' }).config.trustedProxyHops, 1);
  });

  test('refuses an invalid TRUSTED_PROXY_HOPS', () => {
    for (const value of ['abc', '-1', '1.5']) {
      assert.deepEqual(configFromEnv({ TRUSTED_PROXY_HOPS: value }).errors, [
        'TRUSTED_PROXY_HOPS must be a non-negative integer, e.g. 1 behind a single reverse proxy'
      ]);
    }
  });
});

describe('sessionNotBefore', () => {
  test('defaults to 0 and refuses a value that is not a non-negative integer', () => {
    assert.equal(configFromEnv({}).config.sessionNotBefore, 0);
    for (const value of ['abc', 'Infinity', '-1']) {
      assert.deepEqual(configFromEnv({ SESSION_NOT_BEFORE: value }).errors, [
        'SESSION_NOT_BEFORE must be a non-negative integer, e.g. 1704067200000'
      ]);
    }
  });
});

describe('llm', () => {
  test('strips trailing slashes from LLM_API_BASE_URL', () => {
    const { config } = configFromEnv({ LLM_API_BASE_URL: 'https://api.example.com/v1//', LLM_CHAT_MODEL: 'm' });
    assert.equal(config.llmApiBaseUrl, 'https://api.example.com/v1');
    assert.equal(config.llmChatModel, 'm');
    assert.equal(config.llmApiKey, null);
  });
});
