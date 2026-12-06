import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

import { routes } from './health.js';

const setupApp = () => {
  const app = new Hono();
  app.route('/health', routes);
  return app;
};

test('GET /health responds with 200', async () => {
  const app = setupApp();
  const res = await app.request('/health');
  assert.equal(res.status, 200);
});

const getHealth = async (rev) => {
  const saved = process.env.GIT_REV;
  if (rev === undefined) delete process.env.GIT_REV;
  else process.env.GIT_REV = rev;
  try {
    const res = await setupApp().request('/health');
    return await res.json();
  } finally {
    if (saved === undefined) delete process.env.GIT_REV;
    else process.env.GIT_REV = saved;
  }
};

test('GET /health answers status, an ISO timestamp and the short commit', async () => {
  const body = await getHealth('0123456789abcdef0123456789abcdef01234567');
  assert.equal(body.status, 'ok');
  assert.equal(new Date(body.timestamp).toISOString(), body.timestamp);
  assert.equal(body.commit, '0123456');
});

test('GET /health answers unknown when GIT_REV is unset', async () => {
  assert.equal((await getHealth(undefined)).commit, 'unknown');
});
