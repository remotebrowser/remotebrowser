import { consola } from 'consola/basic';
import { eta } from './render.js';
import { createCsrfToken } from './auth/csrf.js';
import { currentUser } from './middleware/auth.js';

const DEFAULTS = {
  403: { title: 'Access denied', message: 'You do not have access to this page.' },
  404: { title: 'Page not found', message: 'This page does not exist or was removed.' },
  409: { title: 'Workspace changed', message: 'Your active workspace changed. Reload and try again.' },
  500: { title: 'Something went wrong', message: 'Please try again in a moment.' }
};

const BROWSER_NOT_FOUND = {
  title: 'Browser not found',
  message: 'This browser does not exist or was removed.',
  back: { href: '/browsers', label: 'Back to browsers' }
};

const browserForbidden = (browser) => ({
  message: 'Only the creator of this browser or an Admin can do this.',
  back: { href: `/browsers/${browser.publicId}`, label: 'Back to the browser' }
});

const renderErrorPage = (c, status, { title, message, back } = {}) => {
  const user = c.get('user');
  const page = { ...DEFAULTS[status], ...(title && { title }), ...(message && { message }) };
  const link = back ?? (user ? { href: '/', label: 'Back to dashboard' } : { href: '/signin', label: 'Go to sign in' });
  return c.html(
    eta.render('error', {
      ...page,
      back: link,
      topnav: user ? '/partials/topnav' : '/partials/topnav-static',
      email: user?.email ?? null,
      csrfToken: user ? createCsrfToken(c) : null
    }),
    status
  );
};

const wantsPage = (c) =>
  !c.req.path.startsWith('/api/') &&
  c.req.header('HX-Request') !== 'true' &&
  (c.req.header('Accept') ?? '').includes('text/html');

const handleNotFound = async (c) => {
  if (!wantsPage(c)) {
    return c.text('404 Not Found', 404);
  }
  if (!c.get('user')) {
    c.set('user', await currentUser(c));
  }
  return renderErrorPage(c, 404);
};

const handleError = (err, c) => {
  consola.error(err);
  if (wantsPage(c)) {
    try {
      return renderErrorPage(c, 500);
    } catch (renderError) {
      consola.error(renderError);
    }
  }
  return c.text('Internal Server Error', 500);
};

export { renderErrorPage, handleNotFound, handleError, BROWSER_NOT_FOUND, browserForbidden };
