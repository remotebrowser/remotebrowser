import { consola } from 'consola/basic';
import { readTags } from '../../tags.js';
import { canTerminateBrowser } from '../../middleware/workspace.js';
import {
  getBrowserInstanceByPublicId,
  launchBrowserInstance,
  setBrowserInstanceConfig,
  setBrowserInstanceTags
} from '../../models/browsers.js';
import {
  generateBrowserName,
  browsersReady,
  launchRefusal,
  launchableOses,
  startBrowser,
  launchConfig,
  SCREEN_RESOLUTIONS,
  DEFAULT_SCREEN_RESOLUTION_CHOICE,
  SCREEN_SCALES,
  DEFAULT_SCREEN_SCALE_CHOICE
} from '../browsers/launch.js';
import { terminateBrowser } from '../browsers/terminate.js';
import { suspendBrowserInstance, resumeBrowserInstance } from '../browsers/suspend.js';
import { setBrowserProxy, clearBrowserProxy, maxBrowserStarts } from '../../vms.js';
import {
  BROWSER_APPS,
  DEFAULT_BROWSER_APP,
  DEFAULT_OS,
  OSES,
  normalizeProxyUrl,
  maskProxyUrl,
  resolveBrowserApp,
  resolveOs
} from '../../vm/index.js';

const fail = (status, message, more = {}) => ({ error: { status, message, ...more } });

const wrongState = (message, browser) =>
  fail(409, message, { browserId: browser.publicId, browserStatus: browser.status });

const NOT_FOUND = 'Browser not found.';

const logFailure = (message, error) => consola.error(message, { 'event.domain': 'api', 'error.type': String(error) });

// The settings a launch or a config change may carry. More will join proxy,
// e.g. the allow and deny lists. The rest are only for a launch, as they apply
// when the browser starts. They match the web UI's launch form, with the same
// choices and limits.
const SETTINGS = new Set(['proxy']);
const LAUNCH_SETTINGS = new Set([
  ...SETTINGS,
  'name',
  'description',
  'os',
  'browser',
  'webgl',
  'fonts',
  'screen_resolution',
  'screen_scale',
  'tags'
]);

/** @param {Record<string, unknown>} body */
const readSettings = (body, { launch = false } = {}) => {
  const unknown = Object.keys(body).find((key) => !(launch ? LAUNCH_SETTINGS : SETTINGS).has(key));
  if (unknown !== undefined) return fail(400, `Unknown setting: ${unknown}.`);
  /** @type {Record<string, any>} */
  const settings = {};
  if ('tags' in body) {
    const tags = readTags(body.tags);
    if (tags.error) return tags;
    settings.tags = tags.data;
  }
  if ('name' in body) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 80) return fail(400, 'The name must be a string of 1 to 80 characters.');
    settings.name = name;
  }
  if ('description' in body) {
    const description = typeof body.description === 'string' ? body.description.trim() : null;
    if (description === null || description.length > 140) {
      return fail(400, 'The description must be a string of up to 140 characters.');
    }
    settings.description = description;
  }
  if ('screen_resolution' in body) {
    const choice = SCREEN_RESOLUTIONS.find((resolution) => resolution.value === body.screen_resolution);
    if (!choice) {
      const values = SCREEN_RESOLUTIONS.map((resolution) => resolution.value).join(', ');
      return fail(400, `The screen_resolution must be one of ${values}.`);
    }
    // The default is the image's own, so it sets nothing, as in the web UI.
    settings.screenResolution =
      choice.value === DEFAULT_SCREEN_RESOLUTION_CHOICE ? null : { width: choice.width, height: choice.height };
  }
  if ('screen_scale' in body) {
    const choice = SCREEN_SCALES.find((scale) => scale.scale === body.screen_scale);
    if (!choice) {
      const values = SCREEN_SCALES.map((scale) => scale.scale).join(', ');
      return fail(400, `The screen_scale must be one of ${values}.`);
    }
    settings.screenScale = choice.value === DEFAULT_SCREEN_SCALE_CHOICE ? null : choice.scale;
  }
  if ('os' in body) {
    settings.os = resolveOs(body.os);
    if (!settings.os) return fail(400, `The os must be one of ${Object.keys(OSES).join(', ')}.`);
  }
  if ('browser' in body) {
    settings.browser = resolveBrowserApp(body.browser);
    if (!settings.browser) return fail(400, `The browser must be one of ${Object.keys(BROWSER_APPS).join(', ')}.`);
  }
  if ('webgl' in body) {
    if (typeof body.webgl !== 'boolean') return fail(400, 'The webgl setting must be true or false.');
    settings.webgl = body.webgl;
  }
  if ('fonts' in body) {
    if (typeof body.fonts !== 'string') return fail(400, 'The fonts setting must be a string.');
    if (/[\p{Cc}\uFFFE\uFFFF]/u.test(body.fonts) || !body.fonts.isWellFormed()) {
      return fail(400, 'The fonts setting must not hold control or invalid characters.');
    }
    settings.fonts = body.fonts;
  }
  if ('proxy' in body) {
    if (body.proxy !== null && typeof body.proxy !== 'string') {
      return fail(400, 'The proxy must be a URL, or null to connect directly.');
    }
    try {
      // Normalized here, so a bad URL is refused before anything changes.
      settings.proxy = normalizeProxyUrl(body.proxy);
    } catch (error) {
      return fail(400, `${error.message}.`);
    }
  }
  return { data: settings };
};

const launch = async ({ user, workspace, settings }) => {
  if (!(await browsersReady())) {
    return fail(503, 'Browsers are still being prepared. Please try again in a few minutes.');
  }
  const os = settings.os ?? DEFAULT_OS;
  if (!(await launchableOses()).includes(os)) {
    return fail(503, `${OSES[os].label} browsers are not available here yet. Please try again later.`);
  }
  const webgl = settings.webgl ?? true;
  const app = settings.browser ?? DEFAULT_BROWSER_APP;
  const launched = await launchBrowserInstance({
    workspaceId: workspace.id,
    userId: user.id,
    browserName: settings.name ?? generateBrowserName(),
    browserDescription: settings.description ?? '',
    config: launchConfig({ ...settings, webgl, app }),
    os,
    tags: settings.tags,
    maxStarting: maxBrowserStarts()
  });
  const refusal = launchRefusal(launched);
  if (refusal) return fail(429, refusal.message, { retryAfterSeconds: refusal.retryAfterSeconds });
  if (launched.error) {
    logFailure('API could not launch a browser', launched.error);
    return fail(500, 'Unable to launch the browser. Please try again.');
  }
  // The proxy is set before the browser starts, so even its first request takes that route.
  void startBrowser({
    workspaceId: workspace.id,
    browserInstanceId: launched.data.browserInstanceId,
    userId: user.id,
    os,
    proxy: settings.proxy ?? null,
    screenResolution: settings.screenResolution ?? null,
    screenScale: settings.screenScale ?? null,
    webgl,
    fonts: settings.fonts ?? '',
    app
  });
  return { data: launched.data };
};

const loadBrowser = async ({ workspace, browserId }) => {
  const result = await getBrowserInstanceByPublicId({ workspaceId: workspace.id, publicId: browserId });
  if (result.error) {
    logFailure('API could not read a browser', result.error);
    return fail(503, 'Unable to read the browser. Please try again.');
  }
  if (!result.data) return fail(404, NOT_FOUND);
  return { data: result.data };
};

const loadManagedBrowser = async ({ user, workspace, browserId, action }) => {
  const browser = await loadBrowser({ workspace, browserId });
  if (browser.error) return browser;
  if (!canTerminateBrowser(browser.data, workspace, user)) {
    return fail(403, `Only the creator of this browser, or an Admin, may ${action} it.`);
  }
  return browser;
};

const terminate = async ({ user, workspace, browserId }) => {
  const browser = await loadManagedBrowser({ user, workspace, browserId, action: 'terminate' });
  if (browser.error) return browser;
  const terminated = await terminateBrowser({ user, workspace, browser: browser.data });
  if (terminated.error) return fail(502, 'Unable to terminate the browser. Please try again.');
  return { data: browser.data };
};

const setTags = async ({ user, workspace, browserId, tags }) => {
  try {
    const browser = await loadManagedBrowser({ user, workspace, browserId, action: 'change the tags on' });
    if (browser.error) return browser;
    const stored = await setBrowserInstanceTags({
      workspaceId: workspace.id,
      browserInstanceId: browser.data.browserInstanceId,
      tags
    });
    if (!stored) return fail(404, NOT_FOUND);
    return { data: { browser_id: browser.data.publicId, tags } };
  } catch (error) {
    logFailure('API could not store browser tags', error);
    return fail(503, 'Unable to store the tags. Please try again.');
  }
};

const suspend = async ({ user, workspace, browserId }) => {
  const browser = await loadManagedBrowser({ user, workspace, browserId, action: 'suspend or resume' });
  if (browser.error) return browser;
  const suspended = await suspendBrowserInstance({ workspaceId: workspace.id, browser: browser.data });
  if (suspended.error === 'NOT_RUNNING') return wrongState('Only a running browser can be suspended.', browser.data);
  if (suspended.error) return fail(502, 'Unable to suspend the browser. Please try again.');
  return { data: browser.data };
};

const resume = async ({ user, workspace, browserId }) => {
  const browser = await loadManagedBrowser({ user, workspace, browserId, action: 'suspend or resume' });
  if (browser.error) return browser;
  const resumed = await resumeBrowserInstance({ workspaceId: workspace.id, browser: browser.data });
  if (resumed.error === 'NOT_SUSPENDED') return wrongState('Only a suspended browser can be resumed.', browser.data);
  if (resumed.error === 'BUSY') return fail(409, 'This browser is already being resumed.');
  if (resumed.error) return fail(502, 'Unable to resume the browser. Please try again.');
  return { data: browser.data };
};

// Settings left out stay as they are. Any change restarts the browser's proxy,
// which drops its open connections, so one call applies them all.
const configure = async ({ user, workspace, browserId, settings }) => {
  const browser = await loadManagedBrowser({ user, workspace, browserId, action: 'configure' });
  if (browser.error) return browser;
  let { config } = browser.data;
  if ('proxy' in settings) {
    // A suspended or starting browser has no guest to write to.
    if (browser.data.status !== 'running') return wrongState('Only a running browser can be configured.', browser.data);
    const { internalBrowserId } = browser.data;
    const applied = settings.proxy
      ? await setBrowserProxy(internalBrowserId, settings.proxy)
      : await clearBrowserProxy(internalBrowserId);
    if (applied.error) {
      logFailure('API could not change a browser proxy', applied.error);
      return fail(502, 'Unable to change the proxy. Please try again.');
    }
    config = { ...config, proxy: maskProxyUrl(settings.proxy) };
    const stored = await setBrowserInstanceConfig({
      workspaceId: workspace.id,
      browserInstanceId: browser.data.browserInstanceId,
      config
    });
    // The browser already uses the new proxy; only what GET reports is stale.
    if (stored.error) logFailure('API could not store a browser config', stored.error);
  }
  return { data: { browser: browser.data, config, changed: 'proxy' in settings } };
};

export { NOT_FOUND, readSettings, launch, loadBrowser, terminate, setTags, suspend, resume, configure };
