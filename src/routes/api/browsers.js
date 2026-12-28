import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { handleCdpUrlFor } from '../../origin.js';
import { requireApiKey } from '../../middleware/apikey.js';
import { readFilters } from '../../filters.js';
import { canTerminateBrowser } from '../../middleware/workspace.js';
import {
  DEFAULT_HANDLE_TTL_SECONDS,
  MAX_HANDLE_TTL_SECONDS,
  DEFAULT_HANDLE_USAGE_COUNT,
  MAX_HANDLE_USAGE_COUNT,
  MAX_LIVE_HANDLES,
  createBrowserHandle
} from '../../models/browser-handles.js';
import { listBrowserInstancesByWorkspace } from '../../models/browsers.js';
import {
  useBrowserKeyboard,
  useBrowserMouse,
  readBrowserMouse,
  setBrowserRecording,
  listBrowserRecordings,
  exportBrowserRecording
} from '../../vms.js';
import { parseKeyActions, parseMouseActions } from '../../vm/index.js';
import { LISTED_STATUSES, describeBrowser, configResponse } from './views.js';
import {
  NOT_FOUND,
  readSettings,
  readSuspendOptions,
  launch,
  loadBrowser as loadBrowserById,
  terminate,
  suspend,
  resume,
  configure
} from './actions.js';

// Documented in docs/api.md. A browser_id is the browser's public id, and a key
// reaches only the browsers of its own workspace.

export const routes = new Hono();

routes.use('*', requireApiKey);

const sendError = (c, { status, message, browserId, browserStatus, retryAfterSeconds }) => {
  if (retryAfterSeconds !== undefined) c.header('Retry-After', String(retryAfterSeconds));
  const body = browserId ? { error: message, browser_id: browserId, status: browserStatus } : { error: message };
  return c.json(body, status);
};

const actor = (c) => ({ user: c.get('user'), workspace: c.get('workspace'), browserId: c.req.param('browserId') });

const loadBrowser = (c) => loadBrowserById(actor(c));

// An empty body is fine, so a bare POST still works.
const readBodyObject = async (c) => {
  const text = await c.req.text();
  if (text.trim() === '') return { body: {} };
  /** @type {any} */
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { response: c.json({ error: 'The request body must be JSON.' }, 400) };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { response: c.json({ error: 'The request body must be a JSON object.' }, 400) };
  }
  return { body };
};

const readBodySettings = async (c, options) => {
  const { body, response } = await readBodyObject(c);
  if (response) return { response };
  const settings = readSettings(body, options);
  if (settings.error) return { response: sendError(c, settings.error) };
  return { settings: settings.data };
};

// Secrets in the stored config are masked already.
const logAction = (c, message, browser) => {
  consola.info(message, {
    'event.domain': 'api',
    'user.id': c.get('user').id,
    'workspace.id': c.get('workspace').id,
    'browser.public_id': browser.publicId,
    ...c.get('credentialLogAttributes')
  });
};

routes.post('/', async (c) => {
  const { settings, response } = await readBodySettings(c, { launch: true });
  if (response) return response;
  const launched = await launch({ ...actor(c), settings });
  if (launched.error) return sendError(c, launched.error);
  logAction(c, 'API browser launched', launched.data);
  return c.json({ browser_id: launched.data.publicId, status: 'starting' });
});

routes.get('/', async (c) => {
  const filters = readFilters(c.req.queries());
  if (filters.error) return sendError(c, filters.error);
  const listed = await listBrowserInstancesByWorkspace({
    workspaceId: c.get('workspace').id,
    filters: filters.data
  });
  if (listed.error) {
    consola.error('API could not list the browsers', { 'event.domain': 'api', 'error.type': String(listed.error) });
    return c.json({ error: 'Unable to list the browsers. Please try again.' }, 503);
  }
  return c.json(
    listed.data.filter((browser) => LISTED_STATUSES.has(browser.status)).map((browser) => browser.publicId)
  );
});

routes.get('/:browserId', async (c) => {
  const browser = await loadBrowser(c);
  if (browser.error) return sendError(c, browser.error);
  return c.json(describeBrowser(browser.data));
});

routes.delete('/:browserId', async (c) => {
  const terminated = await terminate(actor(c));
  if (terminated.error) return sendError(c, terminated.error);
  return c.json({ browser_id: terminated.data.publicId, status: 'terminated' });
});

routes.post('/:browserId/suspend', async (c) => {
  const { body, response } = await readBodyObject(c);
  if (response) return response;
  const options = readSuspendOptions(body);
  if (options.error) return sendError(c, options.error);
  const suspended = await suspend({ ...actor(c), ...options.data });
  if (suspended.error) return sendError(c, suspended.error);
  logAction(c, 'API browser suspended', suspended.data);
  return c.json({ browser_id: suspended.data.publicId, status: 'suspended' });
});

routes.post('/:browserId/resume', async (c) => {
  const resumed = await resume(actor(c));
  if (resumed.error) return sendError(c, resumed.error);
  logAction(c, 'API browser resumed', resumed.data);
  return c.json({ browser_id: resumed.data.publicId, status: 'running' });
});

routes.get('/:browserId/config', async (c) => {
  const browser = await loadBrowser(c);
  if (browser.error) return sendError(c, browser.error);
  return c.json(configResponse(browser.data, browser.data.config));
});

routes.patch('/:browserId/config', async (c) => {
  const { settings, response } = await readBodySettings(c);
  if (response) return response;
  const configured = await configure({ ...actor(c), settings });
  if (configured.error) return sendError(c, configured.error);
  const { browser, config, changed } = configured.data;
  if (changed) logAction(c, 'API browser configured', browser);
  return c.json(configResponse(browser, config));
});

// The body's `name` field, or the 400 response that says why the body is wrong.
const readInputBody = async (c, name) => {
  /** @type {any} */
  let body;
  try {
    body = JSON.parse(await c.req.text());
  } catch {
    return { response: c.json({ error: 'The request body must be JSON.' }, 400) };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { response: c.json({ error: 'The request body must be a JSON object.' }, 400) };
  }
  const unknown = Object.keys(body).find((key) => key !== name);
  if (unknown) {
    return { response: c.json({ error: `Unknown field: ${unknown}.` }, 400) };
  }
  return { value: body[name] };
};

// Input goes only to a running browser. Returns its row, or the response.
const loadInputBrowser = async (c, refusal) => {
  const browser = await loadBrowser(c);
  if (browser.error) return { response: sendError(c, browser.error) };
  if (browser.data.status !== 'running') {
    return {
      response: c.json({ error: refusal, browser_id: browser.data.publicId, status: browser.data.status }, 409)
    };
  }
  return { browser: browser.data };
};

// Any key of the workspace may use it, as it may drive the browser over CDP.
routes.post('/:browserId/keyboard', async (c) => {
  const { value: actions, response } = await readInputBody(c, 'actions');
  if (response) return response;
  try {
    parseKeyActions(actions);
  } catch (error) {
    return c.json({ error: `${error.message}.` }, 400);
  }
  const loaded = await loadInputBrowser(c, 'Only a running browser can take key presses.');
  if (loaded.response) return loaded.response;
  const { browser } = loaded;
  // The call waits for every event and pause, so the caller learns of a failure.
  const used = await useBrowserKeyboard(browser.internalBrowserId, actions);
  if (used.error) {
    consola.error('API could not use the keyboard of a browser', {
      'event.domain': 'api',
      'error.type': String(used.error),
      'browser.public_id': browser.publicId
    });
    return c.json({ error: 'Unable to use the keyboard. Please try again.' }, 502);
  }
  logAction(c, 'API browser keyboard', browser);
  return c.json({ browser_id: browser.publicId });
});

// The same rights as the keyboard.
routes.post('/:browserId/mouse', async (c) => {
  const { value: actions, response } = await readInputBody(c, 'actions');
  if (response) return response;
  try {
    parseMouseActions(actions);
  } catch (error) {
    return c.json({ error: `${error.message}.` }, 400);
  }
  const loaded = await loadInputBrowser(c, 'Only a running browser can take mouse input.');
  if (loaded.response) return loaded.response;
  const { browser } = loaded;
  // The call waits for every event and pause, so the caller learns of a failure.
  const used = await useBrowserMouse(browser.internalBrowserId, actions);
  if (used.error) {
    consola.error('API could not use the mouse of a browser', {
      'event.domain': 'api',
      'error.type': String(used.error),
      'browser.public_id': browser.publicId
    });
    return c.json({ error: 'Unable to use the mouse. Please try again.' }, 502);
  }
  logAction(c, 'API browser mouse', browser);
  return c.json({ browser_id: browser.publicId });
});

// Read from the guest, so it is right even after a VNC viewer moved the pointer.
routes.get('/:browserId/mouse', async (c) => {
  const loaded = await loadInputBrowser(c, 'Only a running browser has a mouse pointer.');
  if (loaded.response) return loaded.response;
  const { browser } = loaded;
  const read = await readBrowserMouse(browser.internalBrowserId);
  if (read.error || !read.data) {
    if (read.error) {
      consola.error('API could not read the mouse of a browser', {
        'event.domain': 'api',
        'error.type': String(read.error),
        'browser.public_id': browser.publicId
      });
    }
    return c.json({ error: 'Unable to read the mouse position. Please try again.' }, 502);
  }
  const { x, y, visible } = read.data;
  return c.json({ browser_id: browser.publicId, x, y, visible });
});

// Videos can show passwords, so recording needs the same rights as configuring the browser.
const loadRecordedBrowser = async (c) => {
  const browser = await loadBrowser(c);
  if (browser.error) return { response: sendError(c, browser.error) };
  if (!canTerminateBrowser(browser.data, c.get('workspace'), c.get('user'))) {
    return {
      response: c.json(
        { error: 'Only the creator of this browser, or an Admin, may record it or see its videos.' },
        403
      )
    };
  }
  return { browser: browser.data };
};

const recordingRoute = (on) => async (c) => {
  const { browser, response } = await loadRecordedBrowser(c);
  if (response) return response;
  if (browser.status !== 'running') {
    return c.json(
      {
        error: `Only a running browser can ${on ? 'start' : 'stop'} recording.`,
        browser_id: browser.publicId,
        status: browser.status
      },
      409
    );
  }
  const set = await setBrowserRecording(browser.internalBrowserId, on);
  if (set.error) {
    consola.error(`API could not ${on ? 'start' : 'stop'} the recording of a browser`, {
      'event.domain': 'api',
      'error.type': String(set.error),
      'browser.public_id': browser.publicId
    });
    return c.json({ error: `Unable to ${on ? 'start' : 'stop'} the recording. Please try again.` }, 502);
  }
  logAction(c, on ? 'API browser recording started' : 'API browser recording stopped', browser);
  return c.json({ browser_id: browser.publicId, recording: on });
};

routes.post('/:browserId/recording/start', recordingRoute(true));
routes.post('/:browserId/recording/stop', recordingRoute(false));

// In any status. A terminated browser has none left, as they go with its VM.
routes.get('/:browserId/recordings', async (c) => {
  const { browser, response } = await loadRecordedBrowser(c);
  if (response) return response;
  const listed = browser.internalBrowserId ? await listBrowserRecordings(browser.internalBrowserId) : { data: [] };
  if (listed.error) return c.json({ error: 'Unable to list the recordings. Please try again.' }, 502);
  return c.json({
    browser_id: browser.publicId,
    recordings: listed.data.map(({ tab, seconds, bytes }) => ({ tab_id: tab, seconds, bytes }))
  });
});

// One MP4 of all that is encoded so far; frames of the last minute may still wait.
routes.get('/:browserId/recordings/:tabId', async (c) => {
  const { browser, response } = await loadRecordedBrowser(c);
  if (response) return response;
  const exported = browser.internalBrowserId
    ? await exportBrowserRecording(browser.internalBrowserId, c.req.param('tabId'))
    : { data: null };
  if (exported.error) {
    consola.error('API could not export the recording of a browser', {
      'event.domain': 'api',
      'error.type': String(exported.error),
      'browser.public_id': browser.publicId
    });
    return c.json({ error: 'Unable to export the recording. Please try again.' }, 502);
  }
  const notFound = () => c.json({ error: 'Recording not found.' }, 404);
  if (!exported.data) return notFound();
  // Size and bytes from one open file, as a later export or a stop may replace or remove it.
  const file = await open(exported.data, 'r').catch(() => null);
  if (!file) return notFound();
  let size;
  try {
    ({ size } = await file.stat());
  } catch {
    await file.close();
    return notFound();
  }
  const body = /** @type {ReadableStream} */ (Readable.toWeb(file.createReadStream()));
  return c.body(body, 200, { 'content-type': 'video/mp4', 'content-length': String(size) });
});

// A handle is for a tool that takes only a bare websocket URL, with no header
// for the API key. It stops working when it expires or runs out of uses.
const HANDLE_SETTINGS = new Set(['ttl_seconds', 'usage_count']);

const isIntegerIn = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

// Returns the settings, or the response that says what is wrong with them. An
// empty body takes the defaults.
const readHandleSettings = async (c) => {
  const text = await c.req.text();
  /** @type {any} */
  let body = {};
  if (text.trim() !== '') {
    try {
      body = JSON.parse(text);
    } catch {
      return { response: c.json({ error: 'The request body must be JSON.' }, 400) };
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { response: c.json({ error: 'The request body must be a JSON object.' }, 400) };
  }
  const unknown = Object.keys(body).find((key) => !HANDLE_SETTINGS.has(key));
  if (unknown) return { response: c.json({ error: `Unknown setting: ${unknown}.` }, 400) };
  const ttlSeconds = body.ttl_seconds ?? DEFAULT_HANDLE_TTL_SECONDS;
  if (!isIntegerIn(ttlSeconds, 1, MAX_HANDLE_TTL_SECONDS)) {
    return {
      response: c.json(
        { error: `The ttl_seconds must be a whole number of seconds, 1 to ${MAX_HANDLE_TTL_SECONDS}.` },
        400
      )
    };
  }
  const usageCount = body.usage_count ?? DEFAULT_HANDLE_USAGE_COUNT;
  if (!isIntegerIn(usageCount, 1, MAX_HANDLE_USAGE_COUNT)) {
    return {
      response: c.json({ error: `The usage_count must be a whole number, 1 to ${MAX_HANDLE_USAGE_COUNT}.` }, 400)
    };
  }
  return { settings: { ttlSeconds, usageCount } };
};

// Any key of the workspace may create one, as it may drive the browser over CDP.
routes.post('/:browserId/handles', async (c) => {
  const { settings, response } = await readHandleSettings(c);
  if (response) return response;
  const browser = await loadBrowser(c);
  if (browser.error) return sendError(c, browser.error);
  // A starting browser is allowed, so a client can get its URL while it waits.
  if (!LISTED_STATUSES.has(browser.data.status)) {
    return c.json(
      {
        error: 'Only a starting or running browser can have a new handle.',
        browser_id: browser.data.publicId,
        status: browser.data.status
      },
      409
    );
  }
  const created = await createBrowserHandle({
    browserInstanceId: browser.data.browserInstanceId,
    workspaceId: c.get('workspace').id,
    userId: c.get('user').id,
    ttlSeconds: settings.ttlSeconds,
    usageCount: settings.usageCount
  });
  if (created.error === 'TOO_MANY_HANDLES') {
    return c.json({ error: `A browser may have at most ${MAX_LIVE_HANDLES} usable handles.` }, 429);
  }
  // Terminated between the read above and the insert.
  if (created.error === 'NO_SUCH_BROWSER') return c.json({ error: NOT_FOUND }, 404);
  if (created.error) {
    consola.error('API could not create a browser handle', {
      'event.domain': 'api',
      'error.type': String(created.error)
    });
    return c.json({ error: 'Unable to create the handle. Please try again.' }, 500);
  }
  consola.info('API browser handle created', {
    'event.domain': 'api',
    'user.id': c.get('user').id,
    'workspace.id': c.get('workspace').id,
    'browser.public_id': browser.data.publicId,
    'cdp.handle_id': created.data.handleId,
    ...c.get('credentialLogAttributes')
  });
  // The URL carries the secret and is shown only here.
  return c.json(
    {
      handle_id: created.data.handleId,
      expires_timestamp: created.data.expiresTimestamp,
      usage_count: created.data.usageCount,
      cdp_url: handleCdpUrlFor(c, created.data.handle)
    },
    201
  );
});

// The real CDP endpoint is a WebSocket upgrade, served by the relay in src/cdp.js.
routes.get('/:browserId/cdp', (c) => c.json({ error: 'This endpoint needs a WebSocket upgrade.' }, 426));
