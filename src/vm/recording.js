import { existsSync } from 'node:fs';
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  truncate,
  unlink,
  utimes,
  writeFile
} from 'node:fs/promises';
import path from 'node:path';
import { consola } from 'consola/basic';
import { parseCdpLogLine } from './cdp.js';
import { writeGuestFile } from './guest-file.js';
import { run } from './host.js';
import { isWellFormedBrowserId } from './state.js';

// Frames are named by time (recording/<tab>/frames/<ms>.jpg), so the files alone keep order and durations.
// They are encoded in segments and appended to recording/<tab>/video.ts, so JPEGs never pile up.
// cdp.log says when a tab or the recording ends; then video.ts becomes video.mp4.

// cdp-trace in the guest screencasts each tab while this file says "on".
const GUEST_RECORDING_FILE = '/etc/remotebrowser/recording';
const SCREENCAST_FILE = 'screencast.rec';
const LOG_FILE = 'cdp.log';
const RECORDING_DIR = 'recording';
// Each frame starts with it, so a cut frame is skipped up to the next one.
const RECORD_START = Buffer.from('{"tab":"');
// The events of cdp.log that end a segment.
const ENDS = new Set(['tab-closed', 'recording-started', 'recording-stopped']);

const POLL_MS = 2000;
const SEGMENT_SECONDS = 60;
const SEGMENT_BYTES = 32 << 20;
const ENCODE_ATTEMPTS = 3;
// A failed segment waits this long to try again, even with no later segment.
const RETRY_SECONDS = 60;
// A longer gap, e.g. while the VM was suspended, is cut to this.
const MAX_GAP_SECONDS = 60;
const MIN_FRAME_SECONDS = 0.001;
// How long the repeated last frame of a segment lasts.
const REPEAT_SECONDS = 0.001;
// An image is read at 25 fps unless told, which rounds each frame time to
// 40 ms. At this rate, the times keep their ms.
const FRAME_RATE_OPTION = 'option framerate 1000';
// A frame of a 1080p page is well under this.
const MAX_FRAME_BYTES = 8 << 20;
// Room for a whole frame.
const CHUNK_BYTES = 16 << 20;
// cdp-trace keeps each line of cdp.log well under this.
const LOG_CHUNK_BYTES = 1 << 20;
// Freeing disk spawns fallocate, so it waits for this much.
const PUNCH_BYTES = 8 << 20;
// macOS has no fallocate, so the built-in perl calls F_PUNCHHOLE (99 in <sys/fcntl.h>), in whole blocks.
const MACOS_PUNCH_SCRIPT =
  'open(my $f, "+<", $ARGV[0]) or die "$!\\n"; ' + 'fcntl($f, 99, pack("LLqq", 0, 0, 0, $ARGV[1])) or die "$!\\n";';
const MACOS_BLOCK_BYTES = 4096;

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
  if (platform === 'darwin') {
    const blocks = length - (length % MACOS_BLOCK_BYTES);
    return blocks > 0 ? ['perl', '-e', MACOS_PUNCH_SCRIPT, file, String(blocks)] : null;
  }
  return null;
};

// Every segment of a tab has the same size and settings, so they join with no new encode.
const VIDEO = Object.freeze({ width: 1920, height: 1080 });
// Tab ids name dirs, so only plain ones are kept.
const TAB_ID = /^[A-Za-z0-9_-]{1,64}$/;
// Ms since 1970 have 13 digits until the year 2286, so names sort as text.
const TIME_DIGITS = 13;
const FRAME_FILE = /^\d{13}\.jpg$/;
const LIST_FILE = /^\d{13}\.txt$/;
const VIDEO_FILE = 'video.ts';
const VIDEO_STATE_FILE = 'video.json';
const MP4_FILE = 'video.mp4';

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
 * The event of a line of cdp.log that ends a segment, or null.
 * @param {string} line
 * @returns {{event: string, time: number, tab?: string} | null}
 */
const parseEndEvent = (line) => {
  const fields = parseCdpLogLine(line);
  if (!fields || !ENDS.has(fields.event)) return null;
  const time = Date.parse(fields.time) / 1000;
  if (Number.isNaN(time)) return null;
  if (fields.event !== 'tab-closed') return { event: fields.event, time };
  const { tab } = fields;
  return typeof tab === 'string' && TAB_ID.test(tab) ? { event: fields.event, time, tab } : null;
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

const clampDuration = (seconds) => Math.min(MAX_GAP_SECONDS, Math.max(MIN_FRAME_SECONDS, seconds));

const timeName = (ms) => String(ms).padStart(TIME_DIGITS, '0');

/**
 * The ffconcat list of a segment. Each frame lasts until the next one, the
 * last one until endAt.
 * @param {{ms: number}[]} frames
 * @param {number} endAt in seconds
 */
const concatList = (frames, endAt) => {
  const lines = ['ffconcat version 1.0'];
  frames.forEach((frame, index) => {
    const next = index + 1 < frames.length ? frames[index + 1].ms / 1000 : endAt;
    let duration = clampDuration(next - frame.ms / 1000);
    // Room for the repeat below.
    if (index === frames.length - 1) duration = Math.max(MIN_FRAME_SECONDS, duration - REPEAT_SECONDS);
    lines.push(`file frames/${timeName(frame.ms)}.jpg`, FRAME_RATE_OPTION, `duration ${duration.toFixed(6)}`);
  });
  // The demuxer drops the duration of the last file, unless a file follows
  // it. So the last frame is repeated, and the repeat is a frame of its own.
  // It ends the segment 1 ms early, so that it never has the same time as
  // the first frame of the next segment. Its duration here is only for the
  // sum of the durations, the length of the segment.
  lines.push(
    `file frames/${timeName(frames.at(-1).ms)}.jpg`,
    FRAME_RATE_OPTION,
    `duration ${REPEAT_SECONDS.toFixed(6)}`
  );
  return `${lines.join('\n')}\n`;
};

// How long a segment lasts: the sum of the durations in its list.
const listSeconds = (list) =>
  list
    .split('\n')
    .filter((line) => line.startsWith('duration '))
    .reduce((sum, line) => sum + Number(line.slice(9)), 0);

// The files a segment list names.
const listedFiles = (list) =>
  list
    .split('\n')
    .filter((line) => line.startsWith('file '))
    .map((line) => line.slice(5));

// Fedora's FFmpeg lacks libx264.
const ENCODERS = ['libx264', 'libopenh264'];

/**
 * The best H.264 encoder, or null if ffmpeg cannot tell.
 * @param {(argv: string[]) => Promise<{code: number, stdout: string, stderr: string}>} runImpl
 */
const findEncoder = async (runImpl = run) => {
  const { code, stdout } = await runImpl(['ffmpeg', '-hide_banner', '-encoders']);
  if (code !== 0) return null;
  // Lines are "<flags> <name> <description>".
  const names = new Set(stdout.split('\n').map((line) => line.trim().split(/\s+/)[1]));
  return ENCODERS.find((name) => names.has(name)) ?? ENCODERS[0];
};

// Low priority and two threads, so encoding never starves the VMs. The
// offset is the length of the video so far, so that the segment's times go
// on from its end once it is appended.
const encodeArgs = (list, output, offset = 0, encoder = ENCODERS[0]) => [
  'nice',
  '-n',
  '10',
  'ffmpeg',
  '-hide_banner',
  '-loglevel',
  'error',
  '-y',
  '-f',
  'concat',
  // An option in the list needs it. The recorder writes every list, and
  // its files are frames/<ms>.jpg.
  '-safe',
  '0',
  '-i',
  list,
  '-vf',
  `scale=${VIDEO.width}:${VIDEO.height}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
    `pad=${VIDEO.width}:${VIDEO.height}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
  '-fps_mode',
  'vfr',
  '-c:v',
  encoder,
  // OpenH264 has no presets.
  ...(encoder === 'libx264' ? ['-preset', 'veryfast'] : []),
  // With B-frames, frames far apart in time give the MP4 a wrong duration.
  '-bf',
  '0',
  '-threads',
  '2',
  '-output_ts_offset',
  offset.toFixed(6),
  '-f',
  'mpegts',
  output
];

// A still page sends no frames for up to MAX_GAP_SECONDS, and ffmpeg must not close up such gaps.
const exportArgs = (input, output) => [
  'ffmpeg',
  '-hide_banner',
  '-loglevel',
  'error',
  '-y',
  '-dts_delta_threshold',
  String(2 * MAX_GAP_SECONDS),
  '-i',
  input,
  '-c',
  'copy',
  '-movflags',
  '+faststart',
  '-f',
  'mp4',
  output
];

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
 *   now?: () => number,
 *   isRunning?: (browserId: string) => Promise<boolean>,
 *   platform?: string,
 *   punchBytes?: number,
 *   encoder?: string
 * }} options
 */
const createRecorder = ({
  machinesDir,
  log = consola,
  pollMs = POLL_MS,
  runImpl = run,
  now = () => Date.now() / 1000,
  isRunning = async () => true,
  platform = process.platform,
  punchBytes = PUNCH_BYTES,
  encoder
}) => {
  /** @type {Map<string, any>} */
  const states = new Map();
  // One pass per browser at a time, so no frame is read twice.
  /** @type {Map<string, Promise<void>>} */
  const passes = new Map();
  // One ffmpeg at a time, for all browsers.
  let queue = Promise.resolve();
  // Failed encodes by segment list, to give up on one that always fails.
  /** @type {Map<string, number>} */
  const failures = new Map();
  // Tabs whose encode failed, by dir, with when to try again.
  /** @type {Map<string, {browserId: string, final: boolean, at: number}>} */
  const retries = new Map();
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {Promise<void> | null} */
  let polling = null;
  // Set by stop: encodes not yet started wait on disk for the next start.
  let stopping = false;
  /** @type {Promise<string | null> | null} */
  let found = encoder ? Promise.resolve(encoder) : null;

  // Asked again if ffmpeg was not there yet.
  const pickEncoder = async () => {
    found ??= findEncoder(runImpl);
    const name = await found;
    if (name) return name;
    found = null;
    return ENCODERS[0];
  };

  const warn = (message, browserId, error) =>
    log.warn(message, {
      'event.domain': 'recording',
      'rb.browser_id': browserId,
      'error.type': error instanceof Error ? error.message : String(error)
    });

  const browserDir = (browserId) => path.join(machinesDir, browserId, RECORDING_DIR);

  // A crash may leave more bytes in video.ts than this says, but never fewer.
  const readVideo = async (tabDir) => {
    try {
      const { bytes, seconds, last, mp4 } = JSON.parse(await readFile(path.join(tabDir, VIDEO_STATE_FILE), 'utf8'));
      if (Number.isSafeInteger(bytes) && bytes >= 0 && Number.isFinite(seconds) && typeof last === 'string') {
        return { bytes, seconds, last, mp4: Number.isSafeInteger(mp4) ? mp4 : -1 };
      }
    } catch {}
    return { bytes: 0, seconds: 0, last: '', mp4: -1 };
  };

  // MPEG-TS is made to be joined byte by byte. Bytes past what video.json
  // says are from an append that a crash cut, or that it did not record, so
  // they are cut first, and an append done twice gives the same file.
  const append = async (tabDir, segment, video, next) => {
    const data = await readFile(segment);
    const handle = await open(path.join(tabDir, VIDEO_FILE), 'a');
    try {
      await handle.truncate(video.bytes);
      await handle.write(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await writeAtomic(
      path.join(tabDir, VIDEO_STATE_FILE),
      JSON.stringify({ ...next, bytes: video.bytes + data.length })
    );
  };

  // MP4 cannot be appended to, so remake it from video.ts; only on the queue, so no append runs meanwhile.
  const writeMp4 = async (tabDir) => {
    const { mp4, ...state } = await readVideo(tabDir);
    if (state.bytes === 0) return null;
    const output = path.join(tabDir, MP4_FILE);
    // An append drops the MP4 byte count from video.json, so a match means it is current.
    if (mp4 === state.bytes && existsSync(output)) return output;
    // Cut what a crashed append left, so the MP4 has only whole segments.
    const video = path.join(tabDir, VIDEO_FILE);
    if ((await stat(video)).size > state.bytes) await truncate(video, state.bytes);
    const { code, stderr } = await runImpl(exportArgs(video, `${output}.part`));
    if (code !== 0) throw new Error(stderr.trim() || `ffmpeg exited with ${code}`);
    await rename(`${output}.part`, output);
    await writeAtomic(path.join(tabDir, VIDEO_STATE_FILE), JSON.stringify({ ...state, mp4: state.bytes }));
    return output;
  };

  // Appends one segment to the video. Returns false when ffmpeg failed on it
  // and it should be tried again: no later segment may be appended before it.
  const encodeSegment = async ({ browserId, tabDir, name }) => {
    const list = path.join(tabDir, `${name}.txt`);
    const segment = path.join(tabDir, `${name}.ts`);
    // The browser stopped, and its dir is gone.
    if (!existsSync(list)) return true;
    const video = await readVideo(tabDir);
    // In µs, as in the lists, so no error adds up over the segments.
    const seconds = async () => Math.round((video.seconds + listSeconds(await readFile(list, 'utf8'))) * 1e6) / 1e6;
    // Names sort in time order, and segments are appended in that order. A
    // later or equal one means an earlier run appended the segment, and
    // stopped before it cleaned up.
    if (video.last < name) {
      if (!existsSync(segment)) {
        const { code, stderr } = await runImpl(encodeArgs(list, `${segment}.part`, video.seconds, await pickEncoder()));
        if (!existsSync(list)) return true;
        if (code !== 0) {
          const error = stderr.trim() || `ffmpeg exited with ${code}`;
          const attempts = (failures.get(list) ?? 0) + 1;
          if (attempts < ENCODE_ATTEMPTS) {
            failures.set(list, attempts);
            warn('RECORDING unable to encode a segment, will try again', browserId, error);
            return false;
          }
          // E.g. a broken frame, or no ffmpeg: frames must not pile up for good.
          failures.delete(list);
          warn('RECORDING dropped a segment that failed to encode', browserId, error);
          // Its time still counts, so the later segments keep their place.
          await writeAtomic(
            path.join(tabDir, VIDEO_STATE_FILE),
            JSON.stringify({ ...video, seconds: await seconds(), last: name })
          );
        } else {
          failures.delete(list);
          await rename(`${segment}.part`, segment);
        }
      }
      if (existsSync(segment)) await append(tabDir, segment, video, { seconds: await seconds(), last: name });
    }
    // The list goes last, as it is what says the work is not done.
    await unlink(segment).catch(() => {});
    await unlink(`${segment}.part`).catch(() => {});
    const files = new Set(listedFiles(await readFile(list, 'utf8')));
    await Promise.all([...files].map((file) => unlink(path.join(tabDir, file)).catch(() => {})));
    await unlink(list);
    return true;
  };

  // Every list that waits in the tab, oldest first, so a failed segment is
  // tried again before any later one is appended.
  const encode = async ({ browserId, tabDir, final = false }) => {
    // A due retry of a closed tab must still make its MP4.
    final ||= retries.get(tabDir)?.final ?? false;
    retries.delete(tabDir);
    const lists = (await readdir(tabDir).catch(() => [])).filter((name) => LIST_FILE.test(name)).sort();
    for (const list of lists) {
      if (stopping) return;
      if (!(await encodeSegment({ browserId, tabDir, name: list.slice(0, -4) }))) {
        retries.set(tabDir, { browserId, final, at: now() + RETRY_SECONDS });
        return;
      }
    }
    // A download makes it if it is missing.
    if (final && !stopping) {
      await writeMp4(tabDir).catch((error) => {
        // No news if the browser stopped, and its dir went, while it ran.
        if (existsSync(tabDir)) warn('RECORDING unable to write the MP4', browserId, error);
      });
    }
  };

  const enqueue = (job) => {
    const next = queue
      .then(() => (stopping ? undefined : encode(job)))
      .catch((error) => {
        // No news if the browser stopped, and its dir went, while it ran.
        if (existsSync(job.tabDir)) warn('RECORDING unable to encode a segment', job.browserId, error);
      });
    queue = next;
    return next;
  };

  const tabState = (state, tab) => {
    let entry = state.tabs.get(tab);
    if (!entry) {
      entry = { frames: [], lastMs: -1, bytes: 0 };
      state.tabs.set(tab, entry);
    }
    return entry;
  };

  // Always after the last frame, as the guest clock may go back and frames may share a ms.
  const nextMs = (entry, seconds) => {
    entry.lastMs = Math.max(Math.round(seconds * 1000), entry.lastMs + 1);
    return entry.lastMs;
  };

  // Picks up where an earlier run stopped: pending frames, and lists not yet encoded.
  const load = async (browserId) => {
    const existing = states.get(browserId);
    if (existing) return existing;
    const dir = browserDir(browserId);
    const offset = Number((await readFile(path.join(dir, 'offset'), 'utf8').catch(() => '')).trim());
    const logOffset = Number((await readFile(path.join(dir, 'log-offset'), 'utf8').catch(() => '')).trim());
    const done = Number.isSafeInteger(logOffset) && logOffset > 0 ? logOffset : 0;
    const state = {
      browserId,
      dir,
      offset: Number.isSafeInteger(offset) && offset > 0 ? offset : 0,
      punched: 0,
      tabs: new Map(),
      // cdp.log is read up to logRead, and done up to logDone. The events
      // read in the last pass, up to pendingEnd, wait for this one.
      logRead: done,
      logDone: done,
      pendingEnd: done,
      /** @type {{event: string, time: number, tab?: string}[]} */
      pending: []
    };
    const tabs = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter(
      (entry) => entry.isDirectory() && TAB_ID.test(entry.name)
    );
    for (const { name: tab } of tabs) {
      const tabDir = path.join(dir, tab);
      const framesDir = path.join(tabDir, 'frames');
      const entry = tabState(state, tab);
      const names = await readdir(tabDir).catch(() => []);
      const frameNames = await readdir(framesDir).catch(() => []);
      const lists = names.filter((name) => LIST_FILE.test(name)).sort();
      // Frames that a list names wait for its encode, so they are not pending.
      const listed = new Set();
      for (const name of lists) {
        for (const file of listedFiles(await readFile(path.join(tabDir, name), 'utf8'))) listed.add(file);
      }
      for (const name of frameNames.filter((name) => FRAME_FILE.test(name) && !listed.has(`frames/${name}`)).sort()) {
        const info = await stat(path.join(framesDir, name));
        entry.frames.push({ ms: Number.parseInt(name, 10), seen: info.mtimeMs / 1000, bytes: info.size });
        entry.bytes += info.size;
      }
      // What a crash left half written.
      for (const name of frameNames.filter((name) => name.endsWith('.part'))) {
        await unlink(path.join(framesDir, name)).catch(() => {});
      }
      const times = [...names, ...frameNames].map((name) => Number.parseInt(name, 10)).filter(Number.isSafeInteger);
      // With all encoded, only video.json still knows the last name. A new
      // frame named before it would count as appended already.
      const { last } = await readVideo(tabDir);
      entry.lastMs = Math.max(-1, ...times, last ? Number(last) : -1);
      if (lists.length > 0) void enqueue({ browserId, tabDir });
    }
    states.set(browserId, state);
    return state;
  };

  // Ends the tab's segment at endAt. With carry, its last frame starts the
  // next one, as the page still shows it. With final, the MP4 is also made.
  const close = async (state, tab, endAt, { carry = false, final = false } = {}) => {
    const entry = state.tabs.get(tab);
    if (!entry || entry.frames.length === 0) return;
    const tabDir = path.join(state.dir, tab);
    const name = timeName(entry.frames[0].ms);
    // Once the list is there, its frames belong to it, also after a restart.
    await writeAtomic(path.join(tabDir, `${name}.txt`), concatList(entry.frames, endAt));
    const last = entry.frames.at(-1);
    entry.frames = [];
    entry.bytes = 0;
    if (carry) {
      // A new name, as the segment's encode removes the old one.
      const ms = nextMs(entry, endAt);
      const file = path.join(tabDir, 'frames', `${timeName(ms)}.jpg`);
      await link(path.join(tabDir, 'frames', `${timeName(last.ms)}.jpg`), file);
      // The mtime says when a frame was seen, for the age of a segment after a restart.
      const seen = now();
      await utimes(file, seen, seen);
      entry.frames.push({ ms, seen, bytes: last.bytes });
      entry.bytes = last.bytes;
    }
    void enqueue({ browserId: state.browserId, tabDir, final });
  };

  const addFrame = async (state, record) => {
    const entry = tabState(state, record.tab);
    const ms = nextMs(entry, record.ts);
    const data = record.data;
    const first = entry.frames[0];
    if (first && ((ms - first.ms) / 1000 >= SEGMENT_SECONDS || entry.bytes + data.length > SEGMENT_BYTES)) {
      await close(state, record.tab, ms / 1000);
    }
    const tabDir = path.join(state.dir, record.tab);
    await mkdir(path.join(tabDir, 'frames'), { recursive: true });
    await writeAtomic(path.join(tabDir, 'frames', `${timeName(ms)}.jpg`), data);
    entry.frames.push({ ms, seen: now(), bytes: data.length });
    entry.bytes += data.length;
  };

  const closeAll = async (state, endAt) => {
    for (const tab of state.tabs.keys()) await close(state, tab, endAt, { final: true });
  };

  const end = async (state, event) => {
    if (event.event === 'tab-closed') {
      await close(state, event.tab, event.time, { final: true });
    } else {
      // A start with frames left means the stop was lost, e.g. as cdp-trace was killed.
      await closeAll(state, event.time);
    }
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

  // The events of cdp.log that end a segment, from where the last read stopped.
  const readEvents = async (state) => {
    const events = [];
    let handleFile;
    try {
      handleFile = await open(path.join(machinesDir, state.browserId, LOG_FILE), 'r');
    } catch {
      return events;
    }
    try {
      const { size } = await handleFile.stat();
      // The file was replaced, e.g. in a reused dir.
      if (state.logRead > size) {
        state.logRead = state.logDone = state.pendingEnd = 0;
        state.pending = [];
      }
      while (state.logRead < size) {
        const buffer = Buffer.alloc(Math.min(LOG_CHUNK_BYTES, size - state.logRead));
        const { bytesRead } = await handleFile.read(buffer, 0, buffer.length, state.logRead);
        const last = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
        if (last < 0) {
          // A line longer than a chunk is no event: skip it.
          if (bytesRead === LOG_CHUNK_BYTES) state.logRead += bytesRead;
          break;
        }
        for (const line of buffer.toString('utf8', 0, last).split('\n')) {
          const event = parseEndEvent(line);
          if (event) events.push(event);
        }
        state.logRead += last + 1;
      }
    } finally {
      await handleFile.close();
    }
    return events;
  };

  // Ends what the events of the last pass say, now that the frames written
  // before them are read too: cdp-trace writes the two ports apart.
  const endPending = async (state, events) => {
    for (const event of state.pending) await end(state, event);
    state.pending = events;
    if (state.pendingEnd !== state.logDone) {
      state.logDone = state.pendingEnd;
      await mkdir(state.dir, { recursive: true });
      await writeAtomic(path.join(state.dir, 'log-offset'), String(state.logDone));
    }
    state.pendingEnd = state.logRead;
  };

  // A still page sends no frames, so its segment closes on age, and only
  // while its VM runs: a suspended VM must not fill its video with stills.
  const closeOld = async (state) => {
    // Its end is on the way.
    if (state.pending.some((event) => event.event !== 'tab-closed')) return;
    if (!(await isRunning(state.browserId).catch(() => false))) return;
    const current = now();
    for (const [tab, entry] of state.tabs) {
      const first = entry.frames[0];
      if (!first || current - first.seen < SEGMENT_SECONDS) continue;
      if (state.pending.some((event) => event.tab === tab)) continue;
      const last = entry.frames.at(-1);
      await close(state, tab, last.ms / 1000 + Math.max(0, current - last.seen), { carry: true });
    }
  };

  const retryDue = (browserId) => {
    const current = now();
    for (const [tabDir, retry] of retries) {
      if (retry.browserId !== browserId || retry.at > current) continue;
      // Kept for its final, till the encode reads it; not due again meanwhile.
      retry.at = Infinity;
      void enqueue({ browserId, tabDir });
    }
  };

  const pass = async (browserId) => {
    const state = await load(browserId);
    // Before the frames, so a frame that came before an event is read by the
    // time the event is used.
    const events = await readEvents(state);
    await read(state);
    await endPending(state, events);
    await closeOld(state);
    retryDue(browserId);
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
      const dir = `${browserDir(browserId)}${path.sep}`;
      for (const list of failures.keys()) if (list.startsWith(dir)) failures.delete(list);
      for (const tabDir of retries.keys()) if (tabDir.startsWith(dir)) retries.delete(tabDir);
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
    // Only browsers that have recorded, or have frames waiting.
    const active = names.filter((name, index) => sizes[index] || states.has(name));
    await Promise.all(active.map(forward));
  };

  const start = () => {
    if (timer) return;
    stopping = false;
    const tick = () => {
      polling ??= forwardAll().finally(() => {
        polling = null;
      });
    };
    tick();
    timer = setInterval(tick, pollMs);
    timer.unref();
  };

  // Waits for every pass and encode that is queued.
  const idle = async () => {
    await polling;
    await queue;
  };

  // Waits only for the segment being encoded, so a long queue never holds up
  // a shutdown. The rest are lists on disk, which load() finds at the next start.
  const stop = async () => {
    stopping = true;
    if (timer) clearInterval(timer);
    timer = null;
    await polling;
    await queue;
  };

  /**
   * The tabs that have video, and how long it is.
   * @param {string} browserId
   * @returns {Promise<{tab: string, seconds: number, bytes: number}[]>}
   */
  const listRecordings = async (browserId) => {
    if (!isWellFormedBrowserId(browserId)) return [];
    const dir = browserDir(browserId);
    const tabs = (await readdir(dir, { withFileTypes: true }).catch(() => [])).filter(
      (entry) => entry.isDirectory() && TAB_ID.test(entry.name)
    );
    const result = [];
    for (const { name: tab } of tabs) {
      const tabDir = path.join(dir, tab);
      const { bytes, seconds, mp4 } = await readVideo(tabDir);
      if (bytes === 0) continue;
      // The MP4 is what a download gets, but only its size while it holds all of video.ts.
      const file = mp4 === bytes ? await stat(path.join(tabDir, MP4_FILE)).catch(() => null) : null;
      result.push({ tab, seconds: Math.round(seconds * 1000) / 1000, bytes: file ? file.size : bytes });
    }
    return result;
  };

  /**
   * The MP4 of a tab's video, remade if out of date, or null if the tab has none.
   * @param {string} browserId
   * @param {string} tab
   */
  const exportRecording = async (browserId, tab) => {
    if (!isWellFormedBrowserId(browserId) || typeof tab !== 'string' || !TAB_ID.test(tab)) return null;
    const tabDir = path.join(browserDir(browserId), tab);
    const job = queue.then(() => writeMp4(tabDir));
    queue = job.then(
      () => {},
      () => {}
    );
    return job;
  };

  return { forward, forwardAll, forget, start, stop, idle, listRecordings, exportRecording };
};

export {
  GUEST_RECORDING_FILE,
  MAX_GAP_SECONDS,
  SEGMENT_BYTES,
  SEGMENT_SECONDS,
  VIDEO,
  concatList,
  createRecorder,
  encodeArgs,
  exportArgs,
  findEncoder,
  parseScreencast,
  parseScreencastHeader,
  punchArgs,
  writeGuestRecording
};
