import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { consola } from 'consola/basic';
import { writeGuestFile } from './guest-file.js';
import { run } from './host.js';
import { isWellFormedBrowserId } from './state.js';

// Frames are named by time (recording/<tab>/frames/<ms>.jpg), so the files alone keep order and durations.

// cdp-trace in the guest screencasts each tab while this file says "on".
const GUEST_RECORDING_FILE = '/etc/remotebrowser/recording';
const SCREENCAST_FILE = 'screencast.rec';
const RECORDING_DIR = 'recording';
// Each frame starts with it, so a cut frame is skipped up to the next one.
const RECORD_START = Buffer.from('{"tab":"');

const POLL_MS = 2000;
// A frame of a 1080p page is well under this.
const MAX_FRAME_BYTES = 8 << 20;
// Room for a whole frame.
const CHUNK_BYTES = 16 << 20;
// Freeing disk spawns fallocate, so it waits for this much.
const PUNCH_BYTES = 8 << 20;

/**
 * The command that frees the first bytes of a file, or null where none can.
 * @param {string} platform
 * @param {string} file
 * @param {number} length
 */
const punchArgs = (platform, file, length) => {
  if (platform === 'linux') {
    return ['fallocate', '--punch-hole', '--offset', '0', '--length', String(length), file];
  }
  return null;
};

// Tab ids name dirs, so only plain ones are kept.
const TAB_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Ms since 1970 have 13 digits until the year 2286, so names sort as text.
const TIME_DIGITS = 13;
const FRAME_FILE = /^\d{13}\.jpg$/;

/**
 * Turns the recording in the guest on or off.
 * @param {{dir: string, on: boolean, connectQmp: Function, attempts?: number}} params
 */
const writeGuestRecording = ({ dir, on, connectQmp, attempts }) =>
  writeGuestFile({
    dir,
    file: GUEST_RECORDING_FILE,
    content: Buffer.from(on ? 'on\n' : 'off\n'),
    connectQmp,
    attempts
  });

/**
 * The header line of a frame in screencast.rec, or null if it is not one.
 * @param {string} line
 * @returns {{tab: string, ts: number, bytes: number} | null}
 */
const parseScreencastHeader = (line) => {
  /** @type {any} */
  let fields;
  try {
    fields = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) return null;
  const { tab, ts, bytes } = fields;
  if (typeof tab !== 'string' || !TAB_ID.test(tab) || typeof ts !== 'number' || !Number.isFinite(ts)) return null;
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_FRAME_BYTES) return null;
  return { tab, ts, bytes };
};

/**
 * The whole frames at the start of a buffer, and the bytes they take; a cut frame is skipped.
 * @param {Buffer} buffer
 * @returns {{records: {tab: string, ts: number, bytes: number, data: Buffer}[], used: number}}
 */
const parseScreencast = (buffer) => {
  const records = [];
  let used = 0;
  // Where the next frame should start, past a broken one.
  const skip = (from) => {
    const next = buffer.indexOf(RECORD_START, from);
    // Junk with no start in it may yet end in the first bytes of one.
    return next >= 0 ? next : Math.max(from, buffer.length - RECORD_START.length + 1);
  };
  while (used < buffer.length) {
    const end = buffer.indexOf(0x0a, used);
    if (end < 0) break;
    const header = parseScreencastHeader(buffer.toString('utf8', used, end));
    if (!header) {
      used = skip(used + 1);
      continue;
    }
    const dataEnd = end + 1 + header.bytes;
    // The rest has not come yet.
    if (dataEnd >= buffer.length) break;
    if (buffer[dataEnd] !== 0x0a) {
      used = skip(end + 1);
      continue;
    }
    records.push({ ...header, data: buffer.subarray(end + 1, dataEnd) });
    used = dataEnd + 1;
  }
  return { records, used };
};

const timeName = (ms) => String(ms).padStart(TIME_DIGITS, '0');

// Written next to it and renamed, so a crash never leaves half a file.
const writeAtomic = async (file, content) => {
  await writeFile(`${file}.part`, content);
  await rename(`${file}.part`, file);
};

/**
 * @param {{
 *   machinesDir: string,
 *   log?: any,
 *   pollMs?: number,
 *   runImpl?: (argv: string[]) => Promise<{code: number, stdout: string, stderr: string}>,
 *   platform?: string,
 *   punchBytes?: number
 * }} options
 */
const createRecorder = ({
  machinesDir,
  log = consola,
  pollMs = POLL_MS,
  runImpl = run,
  platform = process.platform,
  punchBytes = PUNCH_BYTES
}) => {
  /** @type {Map<string, any>} */
  const states = new Map();
  // One pass per browser at a time, so no frame is read twice.
  /** @type {Map<string, Promise<void>>} */
  const passes = new Map();
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {Promise<void> | null} */
  let polling = null;

  const warn = (message, browserId, error) =>
    log.warn(message, {
      'event.domain': 'recording',
      'rb.browser_id': browserId,
      'error.type': error instanceof Error ? error.message : String(error)
    });

  const browserDir = (browserId) => path.join(machinesDir, browserId, RECORDING_DIR);

  const tabState = (state, tab) => {
    let entry = state.tabs.get(tab);
    if (!entry) {
      entry = { lastMs: -1 };
      state.tabs.set(tab, entry);
    }
    return entry;
  };

  // Always after the last frame, as the guest clock may go back and frames may share a ms.
  const nextMs = (entry, seconds) => {
    entry.lastMs = Math.max(Math.round(seconds * 1000), entry.lastMs + 1);
    return entry.lastMs;
  };

  // Picks up where an earlier run stopped.
  const load = async (browserId) => {
    const existing = states.get(browserId);
    if (existing) return existing;
    const dir = browserDir(browserId);
    const offset = Number((await readFile(path.join(dir, 'offset'), 'utf8').catch(() => '')).trim());
    const state = {
      browserId,
      dir,
      offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
      punched: 0,
      tabs: new Map()
    };
    const tabs = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter(
      (entry) => entry.isDirectory() && TAB_ID.test(entry.name)
    );
    for (const { name: tab } of tabs) {
      const framesDir = path.join(dir, tab, 'frames');
      const entry = tabState(state, tab);
      const frameNames = await readdir(framesDir).catch(() => []);
      // What a crash left half written.
      for (const name of frameNames.filter((name) => name.endsWith('.part'))) {
        await unlink(path.join(framesDir, name)).catch(() => {});
      }
      const times = frameNames.filter((name) => FRAME_FILE.test(name)).map((name) => Number.parseInt(name, 10));
      entry.lastMs = Math.max(-1, ...times);
    }
    states.set(browserId, state);
    return state;
  };

  const addFrame = async (state, record) => {
    const entry = tabState(state, record.tab);
    const ms = nextMs(entry, record.ts);
    const tabDir = path.join(state.dir, record.tab);
    await mkdir(path.join(tabDir, 'frames'), { recursive: true });
    await writeAtomic(path.join(tabDir, 'frames', `${timeName(ms)}.jpg`), record.data);
  };

  // QEMU keeps screencast.rec open to append, so the read part is freed with a hole, not cut.
  const punch = async (state, file) => {
    if (state.offset <= state.punched) return;
    const argv = punchArgs(platform, file, state.offset);
    if (!argv) return;
    const { code, stderr } = await runImpl(argv);
    if (code === 0) {
      state.punched = state.offset;
    } else {
      warn('RECORDING unable to free screencast.rec', state.browserId, stderr.trim());
      // Not again for every pass.
      state.punched = state.offset;
    }
  };

  const read = async (state) => {
    const file = path.join(machinesDir, state.browserId, SCREENCAST_FILE);
    let handleFile;
    try {
      handleFile = await open(file, 'r');
    } catch {
      return;
    }
    const start = state.offset;
    try {
      const { size } = await handleFile.stat();
      // The file was replaced, e.g. in a reused dir.
      if (state.offset > size) state.offset = 0;
      while (state.offset < size) {
        const buffer = Buffer.alloc(Math.min(CHUNK_BYTES, size - state.offset));
        const { bytesRead } = await handleFile.read(buffer, 0, buffer.length, state.offset);
        if (bytesRead === 0) break;
        const { records, used } = parseScreencast(buffer.subarray(0, bytesRead));
        for (const record of records) await addFrame(state, record);
        if (used === 0) {
          // No record is longer than a chunk, so this is junk: skip it.
          if (bytesRead === CHUNK_BYTES) state.offset += bytesRead;
          break;
        }
        state.offset += used;
      }
    } finally {
      await handleFile.close();
    }
    if (state.offset !== start) {
      await mkdir(state.dir, { recursive: true });
      await writeAtomic(path.join(state.dir, 'offset'), String(state.offset));
    }
    if (state.offset - state.punched >= punchBytes) await punch(state, file);
  };

  const pass = async (browserId) => {
    const state = await load(browserId);
    await read(state);
  };

  const serial = (browserId, work) => {
    if (!isWellFormedBrowserId(browserId)) return Promise.resolve();
    const previous = passes.get(browserId) ?? Promise.resolve();
    const next = previous
      .then(work)
      .catch((error) => warn('RECORDING unable to read screencast.rec', browserId, error));
    passes.set(browserId, next);
    void next.finally(() => {
      if (passes.get(browserId) === next) passes.delete(browserId);
    });
    return next;
  };

  /** @param {string} browserId */
  const forward = (browserId) => serial(browserId, () => pass(browserId));

  /**
   * Drops a browser and runs `remove` in one serial step, so no pass writes the dir again.
   * @param {string} browserId
   * @param {() => Promise<unknown>} [remove]
   */
  const forget = async (browserId, remove = async () => {}) => {
    if (!isWellFormedBrowserId(browserId)) {
      await remove();
      return;
    }
    let failed = false;
    /** @type {unknown} */
    let failure;
    await serial(browserId, async () => {
      states.delete(browserId);
      await remove().catch((error) => {
        failed = true;
        failure = error;
      });
    });
    if (failed) throw failure;
  };

  const forwardAll = async () => {
    const names = (await readdir(machinesDir).catch(() => [])).filter(isWellFormedBrowserId);
    const sizes = await Promise.all(
      names.map((name) => stat(path.join(machinesDir, name, SCREENCAST_FILE)).catch(() => null))
    );
    // Only browsers that have recorded.
    const active = names.filter((name, index) => sizes[index] || states.has(name));
    await Promise.all(active.map(forward));
  };

  const start = () => {
    if (timer) return;
    const tick = () => {
      polling ??= forwardAll().finally(() => {
        polling = null;
      });
    };
    tick();
    timer = setInterval(tick, pollMs);
    timer.unref();
  };

  // Waits for the pass that is under way.
  const idle = async () => {
    await polling;
  };

  const stop = async () => {
    if (timer) clearInterval(timer);
    timer = null;
    await polling;
  };

  return { forward, forwardAll, forget, start, stop, idle };
};

export { GUEST_RECORDING_FILE, createRecorder, parseScreencast, parseScreencastHeader, punchArgs, writeGuestRecording };
