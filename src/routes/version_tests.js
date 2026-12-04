import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

import { routes } from './version.js';

const getVersion = async (env) => {
  const saved = { GIT_SHA: process.env.GIT_SHA, BUILD_TIME: process.env.BUILD_TIME };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    const app = new Hono();
    app.route('/version', routes);
    const res = await app.request('/version');
    assert.equal(res.status, 200);
    return await res.json();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

test('GET /version answers unknown for every field when the env is unset', async () => {
  const body = await getVersion({ GIT_SHA: undefined, BUILD_TIME: undefined });
  assert.deepEqual(body, { sha: 'unknown', shortSha: 'unknown', buildTime: 'unknown' });
});

test('GET /version uses the env and a 7-character short sha', async () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const body = await getVersion({ GIT_SHA: sha, BUILD_TIME: '2026-12-04T10:00:00Z' });
  assert.deepEqual(body, { sha, shortSha: '0123456', buildTime: '2026-12-04T10:00:00Z' });
});
