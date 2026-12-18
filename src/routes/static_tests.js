import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

import { routes } from './static.js';

const setupApp = () => {
  const app = new Hono();
  app.route('/', routes);
  return app;
};

test('GET /style.css serves the stylesheet as CSS', async () => {
  const app = setupApp();
  const res = await app.request('/style.css');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/css/);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
});

test('GET /robots.txt serves plain text', async () => {
  const app = setupApp();
  const res = await app.request('/robots.txt');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/plain/);
  assert.match(await res.text(), /User-agent:/);
});

test('GET /htmx.min.js serves the script as JavaScript', async () => {
  const app = setupApp();
  const res = await app.request('/htmx.min.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);
});

test('GET /screencast.js serves the script as JavaScript', async () => {
  const app = setupApp();
  const res = await app.request('/screencast.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);
});

test('GET /tagline.js serves the script as JavaScript', async () => {
  const app = setupApp();
  const res = await app.request('/tagline.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);
});

test('GET /theme.js serves the script as JavaScript', async () => {
  const app = setupApp();
  const res = await app.request('/theme.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);
});

test('GET /local-time.js serves the script as JavaScript', async () => {
  const res = await setupApp().request('/local-time.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);
  assert.match(await res.text(), /data-clock/);
});

test('GET /terms serves the terms page as HTML', async () => {
  const app = setupApp();
  const res = await app.request('/terms');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/html/);
});

test('GET /privacy-policy serves the privacy policy as HTML', async () => {
  const app = setupApp();
  const res = await app.request('/privacy-policy');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/html/);
});

test('unknown static path is not found', async () => {
  const app = setupApp();
  const res = await app.request('/missing.css');
  assert.equal(res.status, 404);
});

test('GET /favicon.ico serves the icon without a charset', async () => {
  const app = setupApp();
  const res = await app.request('/favicon.ico');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/x-icon');
});

test('GET /fonts/figtree-variable.woff2 serves the font as woff2 without a charset', async () => {
  const app = setupApp();
  const res = await app.request('/fonts/figtree-variable.woff2');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'font/woff2');
  assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
});

test('GET /playground.js serves the script with the default policy', async () => {
  const app = setupApp();
  const res = await app.request('/playground.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);
  assert.equal(res.headers.get('content-security-policy'), null);
});

test('GET /playground-worker.js may eval, but only reach the CDP relay', async () => {
  const app = new Hono();
  app.use(async (c, next) => {
    await next();
    // Stands in for the routePolicy middleware in src/middleware/security.js.
    c.res.headers.set('Content-Security-Policy', c.get('contentSecurityPolicy'));
  });
  app.route('/', routes);
  const res = await app.request('http://localhost:3000/playground-worker.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);
  assert.equal(
    res.headers.get('content-security-policy'),
    "default-src 'none'; script-src 'unsafe-eval'; connect-src ws://localhost:3000/cdp/"
  );
});

test('GET /filters.js serves the script as JavaScript', async () => {
  const res = await setupApp().request('/filters.js');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /^text\/javascript/);
  assert.match(await res.text(), /htmx:afterRequest/);
});
