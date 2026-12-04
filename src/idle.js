import { consola } from 'consola/basic';

export const IDLE_ACTIONS = ['suspend', 'terminate'];
export const MIN_IDLE_SECONDS = 30;
export const MAX_IDLE_SECONDS = 7 * 24 * 3600;
const SWEEP_INTERVAL = 10_000;
const CLAIM_REFRESH_INTERVAL = 60_000;

const UNIT_SECONDS = { s: 1, m: 60, h: 3600, d: 86400 };
export const parseIdle = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'The idle setting must be an object with after and action, or null to turn it off.' };
  }
  const unknown = Object.keys(value).find((key) => key !== 'after' && key !== 'action');
  if (unknown !== undefined) return { error: `Unknown idle field: ${unknown}.` };
  if (!IDLE_ACTIONS.includes(value.action)) {
    return { error: `The idle action must be exactly one of ${IDLE_ACTIONS.join(', ')}.` };
  }
  let seconds = NaN;
  if (typeof value.after === 'number') {
    seconds = value.after;
  } else if (typeof value.after === 'string') {
    const match = /^(\d+)([smhd])$/.exec(value.after.trim());
    if (match) seconds = Number(match[1]) * UNIT_SECONDS[match[2]];
  }
  if (!Number.isInteger(seconds) || seconds < MIN_IDLE_SECONDS || seconds > MAX_IDLE_SECONDS) {
    return {
      error: `The idle after must be a whole number of seconds or a duration like 30m or 2h, from ${MIN_IDLE_SECONDS} seconds to 7 days.`
    };
  }
  return { idle: { after: seconds, action: value.action } };
};
/** @type {Map<string, number>} */
const lastActivity = new Map();
/** @type {Map<string, number>} */
const connections = new Map();

export const touchBrowser = (internalBrowserId, now = Date.now()) => {
  if (internalBrowserId) lastActivity.set(internalBrowserId, now);
};

export const clientConnected = (internalBrowserId, now = Date.now()) => {
  connections.set(internalBrowserId, (connections.get(internalBrowserId) ?? 0) + 1);
  touchBrowser(internalBrowserId, now);
};

export const clientDisconnected = (internalBrowserId, now = Date.now()) => {
  const left = (connections.get(internalBrowserId) ?? 1) - 1;
  if (left > 0) connections.set(internalBrowserId, left);
  else connections.delete(internalBrowserId);
  touchBrowser(internalBrowserId, now);
};

export const holdBrowser = async (internalBrowserId, run) => {
  clientConnected(internalBrowserId);
  try {
    return await run();
  } finally {
    clientDisconnected(internalBrowserId);
  }
};

export const isConnected = (internalBrowserId) => connections.has(internalBrowserId);

export const resetIdleState = () => {
  lastActivity.clear();
  connections.clear();
};

export const createIdleSweeper = ({
  list,
  claim,
  refresh,
  release,
  isLocal,
  suspend,
  terminate,
  isBusy,
  interval = SWEEP_INTERVAL,
  refreshInterval = CLAIM_REFRESH_INTERVAL,
  now = Date.now
}) => {
  let stopped = false;
  /** @type {Promise<void> | null} */
  let current = null;
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  const warned = new Set();

  const idleFor = (id) => Math.floor((now() - lastActivity.get(id)) / 1000);

  const settle = async (browser, idle) => {
    const { internalBrowserId: id } = browser;
    const due = () =>
      !stopped && browser.status === 'running' && !isConnected(id) && !isBusy(id) && idleFor(id) >= idle.after;
    if (!due()) return;
    const local = await isLocal(id);
    if (local?.data !== true || !due()) return;
    const claimed = await claim(browser, idle);
    if (claimed.error) {
      consola.error('IDLE could not claim a browser', {
        'event.domain': 'idle',
        'browser.public_id': browser.publicId,
        'error.type': String(claimed.error)
      });
      touchBrowser(id, now());
      return;
    }
    if (!claimed.data) return;
    const token = claimed.data;
    const keepClaim = setInterval(() => void Promise.resolve(refresh(browser, token)).catch(() => {}), refreshInterval);
    keepClaim.unref();
    try {
      if (!due()) return;
      const idleSeconds = idleFor(id);
      const result = idle.action === 'suspend' ? await suspend(browser) : await terminate(browser);
      if (result.error) {
        consola.error('IDLE could not act on a browser', {
          'event.domain': 'idle',
          'browser.public_id': browser.publicId,
          'idle.action': idle.action,
          'error.type': String(result.error)
        });
        touchBrowser(id, now());
        return;
      }
      consola.info('IDLE acted on a browser', {
        'event.domain': 'idle',
        'browser.public_id': browser.publicId,
        'idle.action': idle.action,
        'idle.seconds': idleSeconds
      });
    } finally {
      clearInterval(keepClaim);
      await Promise.resolve(release(browser, token)).catch(() => {});
    }
  };

  const visit = async (browser) => {
    try {
      const parsed = parseIdle(browser.idle);
      if (parsed.error) {
        if (!warned.has(browser.publicId)) {
          warned.add(browser.publicId);
          consola.warn('IDLE skips a browser with an invalid policy', {
            'event.domain': 'idle',
            'browser.public_id': browser.publicId
          });
        }
        return;
      }
      if (!lastActivity.has(browser.internalBrowserId)) touchBrowser(browser.internalBrowserId, now());
      await settle(browser, parsed.idle);
    } catch (error) {
      touchBrowser(browser.internalBrowserId, now());
      consola.error('IDLE could not act on a browser', {
        'event.domain': 'idle',
        'browser.public_id': browser.publicId,
        'error.type': String(error)
      });
    }
  };

  const run = async () => {
    try {
      const listed = await list();
      if (listed.error) {
        consola.error('IDLE could not list the browsers', {
          'event.domain': 'idle',
          'error.type': String(listed.error)
        });
        return;
      }
      const policed = new Set(listed.data.map((browser) => browser.internalBrowserId));
      for (const id of lastActivity.keys()) {
        if (!policed.has(id) && !isConnected(id)) lastActivity.delete(id);
      }
      for (const browser of listed.data) {
        if (stopped) return;
        await visit(browser);
      }
    } catch (error) {
      consola.error('IDLE sweep failed', { 'event.domain': 'idle', 'error.type': String(error) });
    }
  };

  const sweep = () => {
    if (stopped || current) return current ?? Promise.resolve();
    current = run().finally(() => {
      current = null;
    });
    return current;
  };

  return {
    sweep,
    start: () => {
      stopped = false;
      timer ??= setInterval(() => void sweep(), interval);
      timer.unref();
    },
    stop: async () => {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      await current;
    }
  };
};
