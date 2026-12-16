import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';

process.env.PGLITE_DATA_DIR = 'memory://';

const { renderErrorPage, handleNotFound, handleError } = await import('./error-page.js');
const { createSessionCookie } = await import('./auth/session.js');
const { findOrCreateUser } = await import('./models/users.js');
const { resetDatabase } = await import('./db/test-database.js');

test.afterEach(async () => resetDatabase());

const HTML = { accept: 'text/html,application/xhtml+xml' };

const setupApp = () => {
  const app = new Hono();
  app.notFound(handleNotFound);
  app.onError(handleError);
  app.get('/boom', () => {
    throw new Error('boom');
  });
  app.get('/api/v1/boom', () => {
    throw new Error('boom');
  });
  return app;
};

const signedInCookie = async () => {
  const user = await findOrCreateUser({ email: 'user@example.com' });
  return `session=${createSessionCookie({ publicId: user.data.publicId, email: 'user@example.com', issuedAt: Date.now() })}`;
};

test('renderErrorPage answers an HTML page with a title, a sentence and a link back', async () => {
  const app = new Hono();
  app.get('/x', (c) => renderErrorPage(c, 404));
  const res = await app.request('/x');
  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type'), /^text\/html/);
  const body = await res.text();
  assert.match(body, /<h1>Page not found<\/h1>/);
  assert.match(body, /<p>This page does not exist or was removed\.<\/p>/);
  assert.match(body, /<nav class="topnav">/);
  assert.match(body, /<a href="\/signin">Go to sign in<\/a>/);
});

test('renderErrorPage shows the signed-in topnav and a dashboard link when there is a user', async () => {
  const app = new Hono();
  app.get('/x', (c) => {
    c.set('user', { email: 'user@example.com' });
    return renderErrorPage(c, 403);
  });
  const res = await app.request('/x');
  assert.equal(res.status, 403);
  const body = await res.text();
  assert.match(body, /<h1>Access denied<\/h1>/);
  assert.match(body, /user@example\.com/);
  assert.match(body, /Sign out/);
  assert.match(body, /<a href="\/">Back to dashboard<\/a>/);
});

test('renderErrorPage takes its own title, sentence and link', async () => {
  const app = new Hono();
  app.get('/x', (c) =>
    renderErrorPage(c, 404, {
      title: 'Browser not found',
      message: 'This browser does not exist or was terminated.',
      back: { href: '/browsers', label: 'Back to browsers' }
    })
  );
  const body = await (await app.request('/x')).text();
  assert.match(body, /<title>Remote Browser - Browser not found<\/title>/);
  assert.match(body, /<h1>Browser not found<\/h1>/);
  assert.match(body, /<a href="\/browsers">Back to browsers<\/a>/);
});

test('an unknown URL opened by a signed-out visitor answers a 404 page with the static topnav', async () => {
  const res = await setupApp().request('/no-such-page', { headers: HTML });
  assert.equal(res.status, 404);
  const body = await res.text();
  assert.match(body, /<h1>Page not found<\/h1>/);
  assert.doesNotMatch(body, /Sign out/);
  assert.match(body, /<a href="\/signin">Go to sign in<\/a>/);
});

test('an unknown URL opened by a signed-in user answers a 404 page with their topnav', async () => {
  const res = await setupApp().request('/no-such-page', { headers: { ...HTML, cookie: await signedInCookie() } });
  assert.equal(res.status, 404);
  const body = await res.text();
  assert.match(body, /user@example\.com/);
  assert.match(body, /<a href="\/">Back to dashboard<\/a>/);
});

test('an unknown URL stays plain text for the API, htmx, and non-HTML requests', async () => {
  const app = setupApp();
  for (const [path, headers] of [
    ['/api/v1/nope', HTML],
    ['/no-such-page', { ...HTML, 'HX-Request': 'true' }],
    ['/no-such-page', { accept: 'image/avif,image/webp,*/*' }]
  ]) {
    const res = await app.request(path, { headers });
    assert.equal(res.status, 404, path);
    assert.match(res.headers.get('content-type'), /^text\/plain/, path);
  }
});

test('an uncaught error answers a 500 page, but plain text for the API', async () => {
  const app = setupApp();
  const page = await app.request('/boom', { headers: HTML });
  assert.equal(page.status, 500);
  assert.match(await page.text(), /<h1>Something went wrong<\/h1>/);
  const api = await app.request('/api/v1/boom', { headers: HTML });
  assert.equal(api.status, 500);
  assert.equal(await api.text(), 'Internal Server Error');
});

test('the app wires the 404 page', async () => {
  const { default: app } = await import('./app.js');
  const res = await app.request('/no-such-page', { headers: HTML });
  assert.equal(res.status, 404);
  assert.match(await res.text(), /<h1>Page not found<\/h1>/);
});
