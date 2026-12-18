import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

Object.assign(process.env, {
  NODE_ENV: 'production',
  SESSION_SECRET: 's'.repeat(32),
  RESOURCE_HMAC_SECRET: 'r'.repeat(32),
  PUBLIC_ORIGIN: 'https://example.com',
  SIGNIN_SENDER_EMAIL: 'signin@example.com',
  SMTP_HOST: 'smtp.example.com',
  SMTP_USER: 'user',
  SMTP_PASSWORD: 'password',
  DATABASE_URL: 'postgres://unused.invalid/db'
});

const { routes } = await import('./dev.js');

const setupApp = () => {
  const app = new Hono();
  app.route('/dev', routes);
  return app;
};

test('production has no dev route to expire invite links or read nonces', async () => {
  const app = setupApp();
  assert.equal((await app.request('/dev/invitations/expire?email=pat%40example.com', { method: 'POST' })).status, 404);
  assert.equal((await app.request('/dev/nonces?email=pat%40example.com')).status, 404);
});
