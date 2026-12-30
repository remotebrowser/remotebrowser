import { Hono } from 'hono';
import { readFile } from 'node:fs/promises';
import { absoluteOrigin } from '../origin.js';

const PUBLIC_DIR = new URL('../../public/', import.meta.url);

const serveFile =
  (path, contentType = 'text/plain') =>
  async (c) => {
    // new URL resolves dot segments, so any path escaping PUBLIC_DIR is caught here.
    const url = new URL(path, PUBLIC_DIR);
    if (!url.pathname.startsWith(PUBLIC_DIR.pathname)) {
      return c.text('Not Found', 404);
    }
    const file = await readFile(url);
    // A charset only makes sense for text; the icon and font are binary.
    const charset = contentType === 'image/x-icon' || contentType === 'font/woff2' ? '' : '; charset=utf-8';
    c.header('Content-Type', `${contentType}${charset}`);
    c.header('Cache-Control', 'public, max-age=3600');
    return c.body(file);
  };

// The worker runs code that the user typed, so it needs eval. Everything else
// is denied: it may only open a websocket to the CDP relay.
const playgroundWorkerPolicy = (c) =>
  `default-src 'none'; script-src 'unsafe-eval'; connect-src ${absoluteOrigin(c).replace(/^http/, 'ws')}/cdp/`;

export const routes = new Hono();

routes.get('/style.css', serveFile('style.css', 'text/css'));
routes.get('/fonts/figtree-variable.woff2', serveFile('fonts/figtree-variable.woff2', 'font/woff2'));
routes.get('/robots.txt', serveFile('robots.txt'));
routes.get('/favicon.ico', serveFile('favicon.ico', 'image/x-icon'));
routes.get('/tagline.js', serveFile('tagline.js', 'text/javascript'));
routes.get('/theme.js', serveFile('theme.js', 'text/javascript'));
routes.get('/local-time.js', serveFile('local-time.js', 'text/javascript'));
routes.get('/screencast.js', serveFile('screencast.js', 'text/javascript'));
routes.get('/usage-chart.js', serveFile('usage-chart.js', 'text/javascript'));
routes.get('/playground.js', serveFile('playground.js', 'text/javascript'));
routes.get('/playground-worker.js', (c) => {
  c.set('contentSecurityPolicy', playgroundWorkerPolicy(c));
  return serveFile('playground-worker.js', 'text/javascript')(c);
});
routes.get('/filters.js', serveFile('filters.js', 'text/javascript'));
routes.get('/workspace-switcher.js', serveFile('workspace-switcher.js', 'text/javascript'));
routes.get('/htmx.min.js', serveFile('htmx.min.js', 'text/javascript'));
routes.get('/terms', serveFile('terms.html', 'text/html'));
routes.get('/privacy-policy', serveFile('privacy-policy.html', 'text/html'));
