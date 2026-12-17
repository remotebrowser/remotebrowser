import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../../render.js';
import { createCsrfToken, verifyCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  requireSubmittedWorkspace,
  buildBrowsersBreadcrumbs,
  loadWorkspaceSwitcherItems
} from '../../middleware/workspace.js';
import { ADJECTIVES, SOLITARY_ANIMALS, randomItem } from '../../wordlist.js';
import {
  launchBrowserInstance,
  recordProvisionedBrowser,
  transitionBrowserInstanceStatus,
  updateBrowserInstanceStatus
} from '../../models/browsers.js';
import { browserMonitors } from '../../browser.js';
import {
  canStartBrowser,
  listLaunchableOses,
  maxBrowserStarts,
  startBrowser as startBrowserVm,
  stopBrowser as stopVm
} from '../../vms.js';
import {
  BROWSER_APPS,
  DEFAULT_BROWSER_APP,
  DEFAULT_OS,
  DEFAULT_SCREEN_RESOLUTION,
  DEFAULT_SCREEN_SCALE,
  OSES,
  isBrowserApp,
  normalizeProxyUrl,
  maskProxyUrl
} from '../../vm/index.js';
import { navigateBrowserToUrl } from '../../cdp.js';
import { formString } from '../../form.js';
import { readTagField } from '../../tags.js';

// Chosen randomly at launch, all privacy-respecting, to fill the first page.
const INITIAL_URLS = ['https://duck.com', 'https://startpage.com', 'https://search.brave.com'];

// Screen sizes in pixels. The default is the image's own, so a
// launch with it sets nothing.
const SCREEN_RESOLUTIONS = [
  { value: 'full-hd', label: 'Full HD', ...DEFAULT_SCREEN_RESOLUTION },
  { value: 'wuxga', label: 'WUXGA', width: 1920, height: 1200 },
  { value: 'qhd', label: 'QHD', width: 2560, height: 1440 },
  { value: '4k', label: '4K', width: 3840, height: 2160 }
].map((resolution) => ({ ...resolution, detail: `${resolution.width}×${resolution.height}` }));
const DEFAULT_SCREEN_RESOLUTION_CHOICE = 'full-hd';

// In percent, the slider's stops. The default is the image's own, so a launch
// with it sets nothing.
const SCREEN_SCALE_RANGE = { min: 100, max: 200, step: 25 };
const SCREEN_SCALES = [100, 125, DEFAULT_SCREEN_SCALE, 175, 200].map((scale) => ({
  value: String(scale),
  label: `${scale}%`,
  scale
}));
const DEFAULT_SCREEN_SCALE_CHOICE = String(DEFAULT_SCREEN_SCALE);

const launchConfig = ({ proxy = null, screenResolution = null, screenScale = null, webgl, fonts = '', app }) => ({
  ...(proxy && { proxy: maskProxyUrl(proxy) }),
  browser: app,
  screenResolution: screenResolution ?? { ...DEFAULT_SCREEN_RESOLUTION },
  screenScale: screenScale ?? DEFAULT_SCREEN_SCALE,
  webgl,
  fonts
});

export const routes = new Hono();

const NOT_READY_ERROR =
  'Browsers are still being prepared, so none can be launched yet. Please come back again in a few minutes.';

// Not ready also covers a failed check: a launch would fail the same way.
const browsersReady = async () => {
  const ready = await canStartBrowser();
  if (ready.error) {
    consola.error(`Unable to check whether a browser can be started: ${ready.error}`);
  }
  return ready.data === true;
};

// What to tell someone whose launch was refused, or null for any other outcome.
// Shared with the REST API, which answers with the same words.
const launchRefusal = (launched) => {
  const seconds = launched.retryAfterSeconds;
  if (launched.error === 'TOO_MANY_STARTING') {
    return {
      message: 'Too many browsers are starting on this server right now. Please try again in a few seconds.',
      retryAfterSeconds: seconds
    };
  }
  if (launched.error !== 'LAUNCH_RATE_LIMITED') {
    return null;
  }
  return {
    // The rate itself is left out on purpose: it is not a promise to anyone.
    message: `This workspace launched too many browsers in the last minute. Please try again in ${seconds} second${seconds === 1 ? '' : 's'}.`,
    retryAfterSeconds: seconds
  };
};

const generateBrowserName = () => `${randomItem(ADJECTIVES)}-${randomItem(SOLITARY_ANIMALS)}`;

// The OSes with a snapshot, which a browser can start on now. A failed check
// offers none, as a launch would fail the same way.
const launchableOses = async () => {
  const listed = await listLaunchableOses();
  if (listed.error) {
    consola.error(`Unable to list the OSes a browser can start on: ${listed.error}`);
  }
  return listed.data ?? [];
};

const defaultOsChoice = (oses) => (oses.includes(DEFAULT_OS) ? DEFAULT_OS : (oses[0] ?? DEFAULT_OS));

// Toggles default checked; error re-renders instead keep submitted values.
const renderBrowserLaunch = async (c, data = {}) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const oses = await launchableOses();
  return eta.render('browsers/launch', {
    email: user.email,
    csrfToken: createCsrfToken(c),
    workspace,
    workspaces: await loadWorkspaceSwitcherItems(c),
    breadcrumbs: buildBrowsersBreadcrumbs(workspace, 'Launch'),
    suggestedName: generateBrowserName(),
    error: null,
    description: '',
    tags: '',
    enableWebgl: true,
    notReady: false,
    oses: oses.map((os) => ({ value: os, label: OSES[os].label })),
    os: defaultOsChoice(oses),
    browserApps: Object.entries(BROWSER_APPS).map(([value, { label }]) => ({ value, label })),
    browserApp: DEFAULT_BROWSER_APP,
    screenResolutions: SCREEN_RESOLUTIONS,
    screenResolution: DEFAULT_SCREEN_RESOLUTION_CHOICE,
    screenScales: SCREEN_SCALES,
    screenScaleRange: SCREEN_SCALE_RANGE,
    screenScale: DEFAULT_SCREEN_SCALE_CHOICE,
    scriptNonce: c.get('secureHeadersNonce'),
    useProxy: false,
    proxy: '',
    ...data
  });
};

// Without the field, e.g. when the server cannot set it, the default.
const parseScreenResolution = (body) => {
  const value = formString(body.screenResolution) || DEFAULT_SCREEN_RESOLUTION_CHOICE;
  return SCREEN_RESOLUTIONS.find((resolution) => resolution.value === value) ?? null;
};

const parseScreenScale = (body) => {
  const value = formString(body.screenScale) || DEFAULT_SCREEN_SCALE_CHOICE;
  return SCREEN_SCALES.find((scale) => scale.value === value) ?? null;
};

const renderBrowserLaunchError = (c, body, error, data = {}) =>
  renderBrowserLaunch(c, {
    error,
    ...data,
    suggestedName: formString(body.name).trim(),
    description: formString(body.description).trim(),
    tags: formString(body.tags),
    enableWebgl: Boolean(body.enableWebgl),
    ...(formString(body.os) && { os: formString(body.os) }),
    ...(formString(body.browserApp) && { browserApp: formString(body.browserApp) }),
    screenResolution: parseScreenResolution(body)?.value ?? DEFAULT_SCREEN_RESOLUTION_CHOICE,
    screenScale: parseScreenScale(body)?.value ?? DEFAULT_SCREEN_SCALE_CHOICE,
    useProxy: Boolean(body.useProxy),
    // Kept, password included, so a typo is easy to fix; it goes back only to its sender.
    proxy: formString(body.proxy).trim()
  });

routes.get('/launch', requireUser, requireWorkspaceRole('User'), async (c) => {
  if (!(await browsersReady())) {
    return c.html(await renderBrowserLaunch(c, { error: NOT_READY_ERROR, notReady: true }), 503);
  }
  return c.html(await renderBrowserLaunch(c));
});

const stopUnownedVm = async (browserId) => {
  const stopped = await stopVm({ browserId });
  if (stopped.error) {
    consola.error(`Unable to stop browser VM ${browserId}: ${stopped.error}`);
  }
};

// Post-response only: may not throw, and navigate/startMonitor are injectable for tests.
const startBrowser = async ({
  workspaceId,
  browserInstanceId,
  userId,
  os = DEFAULT_OS,
  proxy = null,
  screenResolution = null,
  screenScale = null,
  webgl = false,
  fonts = '',
  app = DEFAULT_BROWSER_APP,
  navigate = navigateBrowserToUrl,
  startMonitor = browserMonitors.startBrowserMonitor
}) => {
  // The id is recorded as soon as the VM runs, so the page can show its
  // screen while the browser starts. Both calls share the one write.
  /** @type {{recording: Promise<{data?: boolean, error?: string}> | null}} */
  const once = { recording: null };
  const record = (internalBrowserId) =>
    (once.recording ??= recordProvisionedBrowser({ workspaceId, browserInstanceId, internalBrowserId, userId }));
  const started = await startBrowserVm({
    os,
    proxy,
    screenResolution,
    screenScale,
    webgl,
    fonts,
    app,
    onVmStarted: ({ browserId }) => void record(browserId)
  });
  if (started.error) {
    consola.error(`Unable to start browser ${browserInstanceId}: ${started.error}`);
    const rowBelongsToThisVm = !once.recording || !(await once.recording).error;
    if (rowBelongsToThisVm) {
      await transitionBrowserInstanceStatus({
        workspaceId,
        browserInstanceId,
        fromStatuses: ['starting'],
        toStatus: 'terminated'
      });
    }
    return;
  }
  // Fired once CDP exists, in parallel; best-effort, so nothing waits on it.
  void navigate({ browserId: started.data.browserId, url: randomItem(INITIAL_URLS) }).then((navigated) => {
    if (navigated.error) {
      consola.error(`Unable to navigate browser ${browserInstanceId} to the initial page: ${navigated.error}`);
    }
  });

  const recorded = await record(started.data.browserId);
  if (recorded.error) {
    consola.error(`Unable to record the remote browser id for ${browserInstanceId}: ${recorded.error}`);
    await stopUnownedVm(started.data.browserId);
    return;
  }
  // The VM is up; mark it running now, don't wait for scheduler.
  const running = await updateBrowserInstanceStatus({
    workspaceId,
    browserInstanceId,
    toStatus: 'running'
  });
  if (running.error) {
    consola.error(`Unable to mark browser ${browserInstanceId} as running: ${running.error}`);
    return;
  }
  const terminatedWhileStarting = !running.data;
  if (terminatedWhileStarting) {
    await stopUnownedVm(started.data.browserId);
    return;
  }
  // Watch the browser's status; best-effort, so nothing waits on it.
  void startMonitor({ workspaceId, browserInstanceId, internalBrowserId: started.data.browserId }).then((monitored) => {
    if (monitored.error) {
      consola.error(`Unable to monitor browser ${browserInstanceId}: ${monitored.error}`);
    }
  });
  consola.log(`Started browser ${browserInstanceId} as ${started.data.browserId}`);
};

const handleLaunch = async (c) => {
  const body = await c.req.parseBody();
  if (!verifyCsrfToken(c, body.csrf)) {
    return c.html(renderBrowserLaunchError(c, body, 'Your session expired. Please try again.'), 403);
  }
  const name = formString(body.name).trim();
  if (!name || name.length > 80) {
    return c.html(renderBrowserLaunchError(c, body, 'A browser name (up to 80 characters) is required.'), 400);
  }
  const description = formString(body.description).trim();
  if (description.length > 140) {
    return c.html(renderBrowserLaunchError(c, body, 'The description must be 140 characters or fewer.'), 400);
  }

  const tags = readTagField((await c.req.formData()).getAll('tags'));
  if (tags.error) {
    return c.html(renderBrowserLaunchError(c, body, tags.error.message), 400);
  }

  if (!(await browsersReady())) {
    return c.html(renderBrowserLaunchError(c, body, NOT_READY_ERROR, { notReady: true }), 503);
  }

  // Checked before the instance row exists, so a bad URL leaves nothing behind.
  // Without JavaScript, the URL input stays enabled, so it may hold a value
  // even when the box is not checked.
  /** @type {string | null} */
  let proxy = null;
  if (body.useProxy) {
    try {
      proxy = normalizeProxyUrl(formString(body.proxy));
    } catch (error) {
      return c.html(renderBrowserLaunchError(c, body, `${error.message}.`), 400);
    }
    if (!proxy) {
      return c.html(renderBrowserLaunchError(c, body, 'Enter the proxy URL, or uncheck Use proxy.'), 400);
    }
  }

  const choice = parseScreenResolution(body);
  if (!choice) {
    return c.html(renderBrowserLaunchError(c, body, 'Choose a screen resolution from the list.'), 400);
  }
  const { width, height } = choice;
  const screenResolution = choice.value === DEFAULT_SCREEN_RESOLUTION_CHOICE ? null : { width, height };

  const scaleChoice = parseScreenScale(body);
  if (!scaleChoice) {
    return c.html(
      renderBrowserLaunchError(
        c,
        body,
        `Choose a screen scale from ${SCREEN_SCALE_RANGE.min}% to ${SCREEN_SCALE_RANGE.max}%, in steps of ${SCREEN_SCALE_RANGE.step}%.`
      ),
      400
    );
  }
  const screenScale = scaleChoice.value === DEFAULT_SCREEN_SCALE_CHOICE ? null : scaleChoice.scale;

  // Without the field, e.g. from an older form, the default.
  const oses = await launchableOses();
  const os = formString(body.os) || defaultOsChoice(oses);
  if (!oses.includes(os)) {
    return c.html(renderBrowserLaunchError(c, body, 'Choose an operating system from the list.'), 400);
  }

  const app = formString(body.browserApp) || DEFAULT_BROWSER_APP;
  if (!isBrowserApp(app)) {
    return c.html(renderBrowserLaunchError(c, body, 'Choose a browser from the list.'), 400);
  }

  const webgl = Boolean(body.enableWebgl);
  const user = c.get('user');
  const workspace = c.get('workspace');

  const launched = await launchBrowserInstance({
    workspaceId: workspace.id,
    userId: user.id,
    browserName: name,
    browserDescription: description,
    config: launchConfig({ proxy, screenResolution, screenScale, webgl, app }),
    os,
    tags: tags.data,
    maxStarting: maxBrowserStarts(),
    personalWorkspaceRepair: workspace.isPersonal ? { userId: user.id, email: user.email } : null
  });
  const refusal = launchRefusal(launched);
  if (refusal) {
    c.header('Retry-After', String(refusal.retryAfterSeconds));
    return c.html(renderBrowserLaunchError(c, body, refusal.message), 429);
  }
  if (launched.error) {
    consola.error('launchBrowserInstance failed:', launched.error);
    return c.html(renderBrowserLaunchError(c, body, 'Unable to launch the browser. Please try again.'), 400);
  }

  void startBrowser({
    workspaceId: workspace.id,
    browserInstanceId: launched.data.browserInstanceId,
    userId: user.id,
    os,
    proxy,
    screenResolution,
    screenScale,
    webgl,
    app
  });

  return c.redirect(`/browsers/${launched.data.publicId}`, 303);
};

routes.post('/launch', requireUser, requireWorkspaceRole('User'), requireSubmittedWorkspace, handleLaunch);

export {
  generateBrowserName,
  browsersReady,
  launchRefusal,
  launchableOses,
  startBrowser,
  launchConfig,
  INITIAL_URLS,
  SCREEN_RESOLUTIONS,
  DEFAULT_SCREEN_RESOLUTION_CHOICE,
  SCREEN_SCALES,
  DEFAULT_SCREEN_SCALE_CHOICE
};
