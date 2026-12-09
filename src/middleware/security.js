import { secureHeaders, NONCE } from 'hono/secure-headers';
import { bodyLimit } from 'hono/body-limit';

// Pages are per-request by nature, no-store is the safest default.
const cacheControl = async (c, next) => {
  await next();
  if (!c.res.headers.get('Cache-Control')) {
    c.res.headers.set('Cache-Control', 'private, no-store');
  }
};

// A route may need a different policy (the playground worker needs eval). It sets
// one with c.set('contentSecurityPolicy', ...). Mounted before secureHeaders, so
// it runs after it on the way out and has the last word.
const routePolicy = async (c, next) => {
  await next();
  const policy = c.get('contentSecurityPolicy');
  if (policy) {
    c.res.headers.set('Content-Security-Policy', policy);
  }
  // The MCP login form ends in a redirect to the client, which form-action
  // also governs.
  const formTarget = c.get('formActionTarget');
  const current = c.res.headers.get('Content-Security-Policy');
  if (formTarget && current) {
    c.res.headers.set(
      'Content-Security-Policy',
      current.replace("form-action 'self'", `form-action 'self' ${formTarget}`)
    );
  }
};

const mountSecurity = (app) => {
  app.use(cacheControl);
  app.use(routePolicy);
  app.use(
    secureHeaders({
      crossOriginOpenerPolicy: 'same-origin',
      crossOriginResourcePolicy: 'same-origin',
      crossOriginEmbedderPolicy: 'require-corp',
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        styleSrc: ["'self'"],
        // NONCE stashes a per-request nonce instead of 'unsafe-inline'.
        scriptSrc: ["'self'", NONCE],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'"],
        formAction: ["'self'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"]
      },
      // Deny APIs nothing uses; clipboardWrite stays for the Copy button.
      permissionsPolicy: {
        camera: [],
        microphone: [],
        geolocation: [],
        payment: [],
        usb: [],
        bluetooth: [],
        midi: [],
        magnetometer: [],
        gyroscope: [],
        accelerometer: [],
        displayCapture: [],
        screenWakeLock: [],
        hid: [],
        serial: [],
        clipboardRead: [],
        clipboardWrite: ['self']
      }
    })
  );

  const limitBody = bodyLimit({
    maxSize: 16 * 1024,
    onError: (c) => c.text('Request body too large', 413)
  });
  // GET/HEAD bodies are dropped anyway; skipping avoids building a full Request each time.
  app.use((c, next) => (c.req.method === 'GET' || c.req.method === 'HEAD' ? next() : limitBody(c, next)));
};

export default mountSecurity;
