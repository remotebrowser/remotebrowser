import { open, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { consola } from 'consola/basic';
import { isWellFormedBrowserId } from './state.js';

// The guest's Chromium reports its websocket URL with its own host and port;
// clients must reach it through the forwarded loopback port instead.
const rewriteWsUrl = (wsUrl, baseUrl) => {
  const base = new URL(baseUrl);
  const parsed = new URL(wsUrl);
  parsed.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
  parsed.hostname = base.hostname;
  parsed.port = base.port;
  return parsed.toString();
};

const fetchWebSocketDebuggerUrl = async (fetchImpl, baseUrl, timeoutMs) => {
  const response = await fetchImpl(`${baseUrl}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    throw new Error(`CDP /json/version answered HTTP ${response.status}`);
  }
  const data = await response.json().catch(() => null);
  if (!data || typeof data.webSocketDebuggerUrl !== 'string') {
    throw new Error('CDP /json/version carried no webSocketDebuggerUrl');
  }
  return data.webSocketDebuggerUrl;
};

// cdp.log holds one JSON event per line, written by the guest's cdp-trace (vm/linux/src/cdp-trace.c).

const WORD = /^[a-z][a-z-]*$/;

/**
 * Parses one line of cdp.log, or returns null if it is not an event.
 * @param {string} line
 * @returns {Record<string, unknown> & {event: string, time: string} | null}
 */
const parseCdpLogLine = (line) => {
  /** @type {unknown} */
  let fields;
  try {
    fields = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return null;
  const { event, time } = /** @type {Record<string, unknown>} */ (fields);
  if (typeof event !== 'string' || !WORD.test(event) || typeof time !== 'string') return null;
  return { ...fields, event, time };
};

/**
 * Parses all of cdp.log, skipping an unfinished last line.
 * @param {string} text
 */
const parseCdpLog = (text) => {
  const lines = text.split('\n');
  lines.pop();
  return lines.map(parseCdpLogLine).filter((event) => event !== null);
};

// Polls each VM's cdp.log into the app log; a saved offset sends each event once across restarts.

const POLL_MS = 2000;
// cdp-trace cuts each string to 1 KB, so a line is never near this.
const CHUNK_BYTES = 1 << 20;
const OFFSET_FILE = 'cdp.log.offset';
const WARN_EVENTS = new Set(['tab-crashed', 'navigation-failed']);
// Too frequent for the log; onEvent takes them.
const QUIET_EVENTS = new Set(['net-usage']);

/**
 * Log attributes of one event; filter secrets in URLs here if needed.
 * @param {string} browserId
 * @param {Record<string, unknown> & {event: string, time: string}} event
 */
const cdpLogAttributes = (browserId, event) => {
  /** @type {Record<string, unknown>} */
  const attributes = { 'event.domain': 'cdp', 'rb.browser_id': browserId };
  for (const [key, value] of Object.entries(event)) {
    attributes[`rb.cdp_${key}`] = value;
  }
  return attributes;
};

const readOffset = async (dir) => {
  const text = await readFile(path.join(dir, OFFSET_FILE), 'utf8').catch(() => '');
  const offset = Number(text.trim());
  return Number.isSafeInteger(offset) && offset > 0 ? offset : 0;
};

/**
 * @param {object} options
 * @param {string} options.machinesDir
 * @param {(browserId: string, event: Record<string, unknown> & {event: string, time: string}) => unknown} [options.onEvent]
 *   also gets each event, e.g. for usage accounting; the pass waits for it.
 */
const createCdpLogForwarder = ({ machinesDir, log = consola, pollMs = POLL_MS, onEvent = undefined }) => {
  let listener = onEvent;
  // One pass per browser at a time, so no line is sent twice.
  /** @type {Map<string, Promise<void>>} */
  const passes = new Map();
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {Promise<void> | null} */
  let polling = null;

  const send = async (browserId, line) => {
    const event = parseCdpLogLine(line);
    if (!event) return;
    if (!QUIET_EVENTS.has(event.event)) {
      const level = WARN_EVENTS.has(event.event) ? 'warn' : 'info';
      // A fixed message keeps log cardinality low; the event and browser are attributes.
      log[level]('BROWSER activity', cdpLogAttributes(browserId, event));
    }
    if (!listener) return;
    try {
      await listener(browserId, event);
    } catch (error) {
      log.warn('BROWSER unable to handle a cdp.log event', {
        'event.domain': 'cdp',
        'rb.browser_id': browserId,
        'rb.cdp_event': event.event,
        'error.type': error instanceof Error ? error.message : String(error)
      });
    }
  };

  // A partial last line waits for the next pass.
  const pass = async (browserId) => {
    const dir = path.join(machinesDir, browserId);
    let file;
    try {
      file = await open(path.join(dir, 'cdp.log'), 'r');
    } catch {
      return;
    }
    try {
      const { size } = await file.stat();
      let offset = await readOffset(dir);
      // The file was replaced, e.g. in a reused dir.
      if (offset > size) offset = 0;
      const start = offset;
      while (offset < size) {
        const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, size - offset));
        const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
        if (bytesRead === 0) break;
        const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
        if (end < 0) {
          // A line longer than a chunk is no event: skip it.
          if (bytesRead === CHUNK_BYTES) offset += bytesRead;
          break;
        }
        for (const line of buffer.toString('utf8', 0, end).split('\n')) await send(browserId, line);
        offset += end + 1;
      }
      if (offset !== start) await writeFile(path.join(dir, OFFSET_FILE), String(offset));
    } finally {
      await file.close();
    }
  };

  /**
   * stopBrowser calls this before it removes the dir, so no event is lost.
   * @param {string} browserId
   */
  const forward = (browserId) => {
    if (!isWellFormedBrowserId(browserId)) return Promise.resolve();
    const previous = passes.get(browserId) ?? Promise.resolve();
    const next = previous
      .then(() => pass(browserId))
      .catch((error) => {
        log.warn('BROWSER unable to read cdp.log', {
          'event.domain': 'cdp',
          'rb.browser_id': browserId,
          'error.type': error instanceof Error ? error.message : String(error)
        });
      });
    passes.set(browserId, next);
    void next.finally(() => {
      if (passes.get(browserId) === next) passes.delete(browserId);
    });
    return next;
  };

  const forwardAll = async () => {
    const names = await readdir(machinesDir).catch(() => []);
    await Promise.all(names.filter(isWellFormedBrowserId).map(forward));
  };

  /** @param {{onEvent?: typeof onEvent}} [options] */
  const start = ({ onEvent: handler } = {}) => {
    if (handler) listener = handler;
    if (timer) return;
    const tick = () => {
      // A slow disk must not stack passes.
      polling ??= forwardAll().finally(() => {
        polling = null;
      });
    };
    tick();
    timer = setInterval(tick, pollMs);
    timer.unref();
  };

  // Sends what is left, so a restart does not wait for the next poll.
  const stop = async () => {
    if (timer) clearInterval(timer);
    timer = null;
    await polling;
    await forwardAll();
  };

  return { forward, forwardAll, start, stop };
};

export {
  cdpLogAttributes,
  createCdpLogForwarder,
  fetchWebSocketDebuggerUrl,
  parseCdpLog,
  parseCdpLogLine,
  rewriteWsUrl
};
