import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

import { routes } from './version.js';

test('GET /version responds with the build fields', async () => {
  const app = new Hono();
  app.route('/version', routes);
  const res = await app.request('/version');
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(await res.json()), ['sha', 'shortSha', 'buildTime']);
});
