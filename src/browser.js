import { consola } from 'consola/basic';
import { createBrowserMonitor } from './workers/monitor.js';
import { browserCdpUrl, browserExists, stopBrowser } from './vms.js';
import {
  updateBrowserInstanceStatus,
  listProvisionedBrowserInstances,
  listStuckStartingBrowserInstances,
  deleteBrowserInstance,
  STARTING_WINDOW_MS
} from './models/browsers.js';

// Shared browser logic: status transitions and the monitor registry.

// Pure: pick the next status from a CDP check. null means no change, so callers
// skip the write. Failed startups stay 'starting'; 'terminated' is never
// revisited, and a 'suspended' browser is unreachable on purpose.
const nextBrowserStatus = ({ currentStatus, cdpConnected }) => {
  if (currentStatus === 'terminated' || currentStatus === 'suspended') {
    return null;
  }
  const desired = cdpConnected ? 'running' : { running: 'error', error: 'terminated' }[currentStatus];
  return desired && desired !== currentStatus ? desired : null;
};

// Only this registry writes status rows; workers just report over postMessage.

// A worker exit may be a CDP blip, so drop the monitor only once its VM is
// confirmed gone. That check can fail too, so give up after about 1 hour.
const RESTART_BACKOFF = 2000;
const MAX_RESTART_BACKOFF = 30000;
const MAX_RESTARTS = 122;

// 'ready' proves the CDP connection opened, which is exactly what 'running' means.
const STATUS_FOR_STATE = { ready: 'running', disconnected: 'error', error: 'error', gone: 'terminated' };

// Navigations are surfaced on stdout for now; nothing consumes them yet.
const logNavigation = ({ internalBrowserId, pageId, url }) => {
  consola.log('Browser navigated', {
    'event.domain': 'browser-monitor',
    'rb.browser_id': internalBrowserId,
    'browser.page_id': pageId,
    'browser.url': url
  });
};

const writeStatus = ({ workspaceId, browserInstanceId, state }) => {
  const toStatus = STATUS_FOR_STATE[state];
  if (!toStatus) {
    return;
  }
  void updateBrowserInstanceStatus({ workspaceId, browserInstanceId, toStatus }).then((written) => {
    if (written?.error) {
      consola.error(`Unable to update the status of browser ${browserInstanceId}: ${written.error}`, {
        'event.domain': 'browser-monitor'
      });
    }
  });
};

// A factory so tests can swap the worker, the VM calls and the database.
const createBrowserMonitors = ({
  createMonitor = createBrowserMonitor,
  cdpUrlFor = ({ browserId }) => browserCdpUrl({ browserId }),
  exists = browserExists,
  setStatus = writeStatus,
  listBrowsers = listProvisionedBrowserInstances,
  backoff = RESTART_BACKOFF,
  maxBackoff = MAX_RESTART_BACKOFF,
  maxRestarts = MAX_RESTARTS
} = {}) => {
  /** @type {Map<string, {workspaceId: number, browserInstanceId: number, internalBrowserId: string, cdpUrl: string | null, restarts: number, stopping: boolean, monitor: {stop: () => Promise<void>} | null}>} */
  const monitors = new Map();

  const drop = (record) => {
    record.stopping = true;
    if (monitors.get(record.internalBrowserId) === record) {
      monitors.delete(record.internalBrowserId);
    }
  };

  const markGone = (record) => {
    consola.info('Browser is gone; removing its monitor', {
      'event.domain': 'browser-monitor',
      'rb.browser_id': record.internalBrowserId
    });
    drop(record);
    setStatus({ workspaceId: record.workspaceId, browserInstanceId: record.browserInstanceId, state: 'gone' });
  };

  const restart = async (record) => {
    // A stop we asked for is not a crash.
    if (record.stopping) {
      return;
    }
    record.restarts += 1;
    const { data: present, error } = await exists({ browserId: record.internalBrowserId });
    if (record.stopping) {
      return;
    }
    // Only a definite "gone" ends the monitor; a failed check proves nothing.
    if (present === false) {
      markGone(record);
      return;
    }
    if (record.restarts > maxRestarts) {
      consola.error('Browser monitor gave up after repeated failures', {
        'event.domain': 'browser-monitor',
        'rb.browser_id': record.internalBrowserId,
        'browser.restarts': record.restarts
      });
      drop(record);
      return;
    }
    consola.warn('Browser monitor exited; restarting', {
      'event.domain': 'browser-monitor',
      'rb.browser_id': record.internalBrowserId,
      'browser.restarts': record.restarts,
      'browser.check_error': error ?? null
    });
    const timer = setTimeout(
      () => {
        if (!record.stopping) {
          spawn(record);
        }
      },
      Math.min(backoff * 2 ** (record.restarts - 1), maxBackoff)
    );
    timer.unref?.();
  };

  const spawn = (record) => {
    const { workspaceId, browserInstanceId, internalBrowserId, cdpUrl } = record;
    record.monitor = createMonitor({
      internalBrowserId,
      cdpUrl,
      onNavigation: ({ pageId, url }) => logNavigation({ internalBrowserId, pageId, url }),
      onStatus: ({ state }) => {
        // A message still in flight after a stop must not overwrite the status
        // of a browser that is being terminated.
        if (record.stopping) {
          return;
        }
        // A healthy connection clears the backoff, so only a streak of failures slows retries.
        if (state === 'ready') {
          record.restarts = 0;
        }
        setStatus({ workspaceId, browserInstanceId, state });
      },
      onExit: () => void restart(record)
    });
  };

  // Idempotent: the entry is added before the first await, so two calls cannot
  // start two workers for the same browser.
  const startBrowserMonitor = async ({ workspaceId, browserInstanceId, internalBrowserId, cdpUrl }) => {
    if (typeof internalBrowserId !== 'string' || internalBrowserId === '') {
      return { error: 'INVALID_BROWSER_ID' };
    }
    if (monitors.has(internalBrowserId)) {
      return { data: true };
    }
    const record = {
      workspaceId,
      browserInstanceId,
      internalBrowserId,
      cdpUrl: cdpUrl ?? null,
      restarts: 0,
      stopping: false,
      monitor: null
    };
    monitors.set(internalBrowserId, record);
    if (!record.cdpUrl) {
      try {
        record.cdpUrl = await cdpUrlFor({ browserId: internalBrowserId });
      } catch {
        record.cdpUrl = null;
      }
    }
    // A stop during the await already removed the slot; spawning now would leak a worker.
    if (record.stopping) {
      return { data: false };
    }
    if (!record.cdpUrl) {
      const { data: present } = await exists({ browserId: internalBrowserId });
      (present === false && !record.stopping ? markGone : drop)(record);
      return { error: 'CDP_URL_UNAVAILABLE' };
    }
    spawn(record);
    return { data: true };
  };

  // Monitors live in memory, so a restart needs one for every existing browser.
  const startAllBrowserMonitors = async () => {
    const listed = await listBrowsers();
    if (listed.error) {
      return { error: listed.error };
    }
    const results = await Promise.all(listed.data.map((browser) => startBrowserMonitor(browser)));
    return { data: { started: results.filter((result) => result.data).length, total: results.length } };
  };

  const stopBrowserMonitor = async ({ internalBrowserId }) => {
    const record = monitors.get(internalBrowserId);
    if (!record) {
      return { data: false };
    }
    drop(record);
    await record.monitor?.stop();
    return { data: true };
  };

  const stopAllBrowserMonitors = async () => {
    const running = [...monitors.values()];
    for (const record of running) {
      drop(record);
    }
    await Promise.allSettled(running.map((record) => record.monitor?.stop() ?? Promise.resolve()));
  };

  const isMonitored = (internalBrowserId) => monitors.has(internalBrowserId);
  const monitoredCount = () => monitors.size;

  return {
    startBrowserMonitor,
    startAllBrowserMonitors,
    stopBrowserMonitor,
    stopAllBrowserMonitors,
    isMonitored,
    monitoredCount
  };
};

const browserMonitors = createBrowserMonitors();

// A start that never finished holds a VM and a 'starting' row forever, so the
// scheduler removes both. A few per run keeps one run short.
const STUCK_BROWSERS_PER_RUN = 8;

const removeStuckBrowsers = async ({
  listStuck = listStuckStartingBrowserInstances,
  stop = stopBrowser,
  stopMonitor = ({ internalBrowserId }) => browserMonitors.stopBrowserMonitor({ internalBrowserId }),
  remove = deleteBrowserInstance,
  limit = STUCK_BROWSERS_PER_RUN
} = {}) => {
  const listed = await listStuck({ limit });
  if (listed.error) {
    return { error: listed.error };
  }
  let removed = 0;
  for (const browser of listed.data) {
    const { workspaceId, browserInstanceId, internalBrowserId, publicId } = browser;
    consola.error(`Browser ${publicId} has been starting for over ${STARTING_WINDOW_MS / 60000} minutes; removing it`, {
      'event.domain': 'browser',
      'workspace.id': workspaceId,
      'browser.public_id': publicId,
      'rb.browser_id': internalBrowserId || null
    });
    // Keep the row while the VM may still run, so the next run tries again.
    const stopped = await stop({ browserId: internalBrowserId });
    if (stopped.error) {
      consola.error(`Unable to stop the VM of stuck browser ${publicId}: ${stopped.error}`, {
        'event.domain': 'browser'
      });
      continue;
    }
    if (internalBrowserId) {
      await stopMonitor({ internalBrowserId });
    }
    const deleted = await remove({ workspaceId, browserInstanceId });
    if (deleted.error) {
      consola.error(`Unable to delete stuck browser ${publicId}: ${deleted.error}`, { 'event.domain': 'browser' });
      continue;
    }
    removed += 1;
  }
  return { data: removed };
};

const stopDeletedBrowsers = async (
  jobs,
  {
    stop = stopBrowser,
    stopMonitor = ({ internalBrowserId }) => browserMonitors.stopBrowserMonitor({ internalBrowserId })
  } = {}
) => {
  for (const { data, retryCount, retryLimit } of jobs) {
    const stopped = await stop({ browserId: data.browserId });
    if (stopped.error) {
      if (retryCount >= retryLimit) {
        consola.error(`Unable to stop the VM of a deleted workspace, no retries left: ${stopped.error}`, {
          'event.domain': 'browser',
          'rb.browser_id': data.browserId
        });
      }
      throw new Error(stopped.error);
    }
    await stopMonitor({ internalBrowserId: data.browserId });
  }
};

export {
  nextBrowserStatus,
  browserMonitors,
  createBrowserMonitors,
  removeStuckBrowsers,
  stopDeletedBrowsers,
  STUCK_BROWSERS_PER_RUN
};
