import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  GUEST_RECORDING_FILE,
  concatList,
  createRecorder,
  encodeArgs,
  findEncoder,
  parseScreencast,
  parseScreencastHeader,
  punchArgs,
  writeGuestRecording
} from './recording.js';
import { run } from './host.js';

const ID = 'br-1';
const TAB = '59A16104BA948F25216FA9A2A38B4945';
const OTHER = '1EE445F1C72D982DC09E29CB46A1CFB3';
const T0 = 1796724000;
const iso = (seconds) => new Date(seconds * 1000).toISOString();
// The name of a frame or segment at that time.
const ms = (seconds) => String(Math.round(seconds * 1000));
const jpeg = (n) => `jpeg-${n}`;

// A frame's header line, then its JPEG, raw, and a newline.
const frame = (tab, at, n = 0, data = jpeg(n)) =>
  `${JSON.stringify({ tab, ts: at, bytes: Buffer.byteLength(data) })}\n${data}\n`;
// A line of cdp.log.
const event = (name, at, extra = {}) => `${JSON.stringify({ event: name, time: iso(at), ...extra })}\n`;

const setup = async (t, options = {}) => {
  const root = await mkdtemp(path.join(tmpdir(), 'recording-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const machinesDir = path.join(root, 'machines');
  await mkdir(path.join(machinesDir, ID), { recursive: true });
  const screencast = path.join(machinesDir, ID, 'screencast.rec');
  const cdpLog = path.join(machinesDir, ID, 'cdp.log');
  await writeFile(screencast, '');
  await writeFile(cdpLog, '');
  const calls = [];
  let clock = T0;
  const log = { warn: (...args) => calls.push(['warn', ...args]), info: () => {} };
  // A stand-in for ffmpeg and fallocate: writes the output file it names.
  const runImpl = async (argv) => {
    calls.push(argv);
    if (argv.includes('ffmpeg')) await writeFile(argv.at(-1), `[${path.basename(argv.at(-1), '.ts.part')}]`);
    return { code: 0, stdout: '', stderr: '' };
  };
  const make = () =>
    createRecorder({
      machinesDir,
      log,
      runImpl,
      now: () => clock,
      platform: 'linux',
      punchBytes: 1,
      encoder: 'libx264',
      ...options
    });
  return {
    machinesDir,
    screencast,
    cdpLog,
    calls,
    make,
    tabDir: (tab) => path.join(machinesDir, ID, 'recording', tab),
    setClock: (seconds) => {
      clock = seconds;
    }
  };
};

// An event waits one pass, so the frames before it are read first.
const settle = async (recorder) => {
  await recorder.forward(ID);
  await recorder.forward(ID);
  await recorder.idle();
};

const encodes = (calls) => calls.filter((argv) => Array.isArray(argv) && argv.includes('libx264'));
const offsets = (calls) => encodes(calls).map((argv) => argv[argv.indexOf('-output_ts_offset') + 1]);
const video = (dir) => readFile(path.join(dir, 'video.ts'), 'utf8');
const videoState = async (dir) => JSON.parse(await readFile(path.join(dir, 'video.json'), 'utf8'));

test('parseScreencastHeader reads the header of a frame', () => {
  assert.deepEqual(parseScreencastHeader(frame(TAB, T0, 1).split('\n')[0]), { tab: TAB, ts: T0, bytes: 6 });
});

test('parseScreencastHeader refuses what is not the header of a frame', () => {
  for (const line of [
    '',
    'null',
    '[]',
    '{"tab":"',
    JSON.stringify({ tab: TAB, ts: T0 }),
    JSON.stringify({ tab: TAB, bytes: 1 }),
    JSON.stringify({ ts: T0, bytes: 1 }),
    JSON.stringify({ tab: TAB, ts: 'never', bytes: 1 }),
    JSON.stringify({ tab: TAB, ts: T0, bytes: 0 }),
    JSON.stringify({ tab: TAB, ts: T0, bytes: 1.5 }),
    JSON.stringify({ tab: TAB, ts: T0, bytes: 9 << 20 }),
    JSON.stringify({ tab: '../etc', ts: T0, bytes: 1 })
  ]) {
    assert.equal(parseScreencastHeader(line), null, line);
  }
});

test('parseScreencast reads raw JPEGs by their size, whatever bytes they hold', () => {
  const data = `a\n${frame(OTHER, T0, 9)}b`;
  const text = frame(TAB, T0, 0) + frame(TAB, T0 + 1, 1, data) + frame(TAB, T0 + 2, 2);
  const { records, used } = parseScreencast(Buffer.from(text));
  assert.equal(used, Buffer.byteLength(text));
  assert.deepEqual(
    records.map((record) => [record.tab, record.ts]),
    [
      [TAB, T0],
      [TAB, T0 + 1],
      [TAB, T0 + 2]
    ]
  );
  assert.equal(records[1].data.toString(), data);
});

test('parseScreencast waits for the rest of a frame', () => {
  const whole = frame(TAB, T0, 0);
  const text = whole + frame(TAB, T0 + 1, 1);
  for (const cut of [whole.length + 5, text.length - 1]) {
    const { records, used } = parseScreencast(Buffer.from(text.slice(0, cut)));
    assert.equal(records.length, 1);
    assert.equal(used, whole.length);
  }
});

test('parseScreencast skips a frame that the guest left cut, up to the next one', () => {
  const cut = frame(TAB, T0, 0, 'x'.repeat(100)).slice(0, -40);
  const next = frame(TAB, T0 + 1, 1) + frame(TAB, T0 + 2, 2);
  const text = cut + next + 'x'.repeat(100);
  const { records } = parseScreencast(Buffer.from(text));
  assert.deepEqual(
    records.map((record) => record.data.toString()),
    ['jpeg-1', 'jpeg-2']
  );
});

test('concatList makes each frame last until the next, cuts long gaps, and repeats the last file 1 ms early', () => {
  const list = concatList([{ ms: T0 * 1000 }, { ms: T0 * 1000 + 500 }, { ms: (T0 + 1000) * 1000 }], T0 + 1001);
  assert.equal(
    list,
    [
      'ffconcat version 1.0',
      `file frames/${ms(T0)}.jpg`,
      'option framerate 1000',
      'duration 0.500000',
      `file frames/${ms(T0 + 0.5)}.jpg`,
      'option framerate 1000',
      'duration 60.000000',
      `file frames/${ms(T0 + 1000)}.jpg`,
      'option framerate 1000',
      'duration 0.999000',
      `file frames/${ms(T0 + 1000)}.jpg`,
      'option framerate 1000',
      'duration 0.001000',
      ''
    ].join('\n')
  );
});

test('encodeArgs runs ffmpeg at a low priority with two threads, from the end of the video', () => {
  const args = encodeArgs('/r/a.txt', '/r/a.ts.part', 61.5);
  assert.deepEqual(args.slice(0, 4), ['nice', '-n', '10', 'ffmpeg']);
  assert.equal(args[args.indexOf('-threads') + 1], '2');
  assert.equal(args[args.indexOf('-output_ts_offset') + 1], '61.500000');
  assert.equal(args.at(-1), '/r/a.ts.part');
});

test('encodeArgs uses OpenH264, with no preset, when told', () => {
  const args = encodeArgs('/r/a.txt', '/r/a.ts.part', 0, 'libopenh264');
  assert.equal(args[args.indexOf('-c:v') + 1], 'libopenh264');
  assert.ok(!args.includes('-preset'));
  assert.equal(args[args.indexOf('-bf') + 1], '0');
});

// A short `ffmpeg -encoders` output.
const encoderList = (...names) =>
  [
    'Encoders:',
    ' V..... = Video',
    ' ------',
    ...names.map((name) => ` V....D ${name}             H.264 (codec h264)`),
    ' V....D h264_vaapi           H.264/AVC (VAAPI) (codec h264)'
  ].join('\n');

test('findEncoder prefers libx264, and falls back to OpenH264', async () => {
  const answer =
    (stdout, code = 0) =>
    async () => ({ code, stdout, stderr: '' });
  assert.equal(await findEncoder(answer(encoderList('libopenh264', 'libx264'))), 'libx264');
  assert.equal(await findEncoder(answer(encoderList('libopenh264'))), 'libopenh264');
  // The encode then reports what is missing.
  assert.equal(await findEncoder(answer(encoderList())), 'libx264');
  assert.equal(await findEncoder(answer('', 127)), null);
});

test('the recorder encodes with the encoder that ffmpeg has, and asks once', async (t) => {
  const { screencast, machinesDir } = await setup(t);
  const asked = [];
  const encoders = [];
  const recorder = createRecorder({
    machinesDir,
    runImpl: async (argv) => {
      if (argv.includes('-encoders')) {
        asked.push(argv);
        return { code: 0, stdout: encoderList('libopenh264'), stderr: '' };
      }
      if (argv.includes('-c:v')) encoders.push(argv[argv.indexOf('-c:v') + 1]);
      await writeFile(argv.at(-1), 'ts');
      return { code: 0, stdout: '', stderr: '' };
    },
    platform: 'darwin'
  });
  await writeFile(screencast, frame(TAB, T0, 0) + frame(TAB, T0 + 61, 1) + frame(TAB, T0 + 122, 2));
  await recorder.forward(ID);
  await recorder.idle();
  assert.deepEqual(encoders, ['libopenh264', 'libopenh264']);
  assert.equal(asked.length, 1);
});

test('writeGuestRecording writes on or off into the guest', async () => {
  const written = [];
  const connectQmp = async () => ({
    execute: async (command, args) => {
      written.push([command, args]);
      return command === 'guest-file-write' ? { count: Buffer.from(args['buf-b64'], 'base64').length } : 7;
    },
    close: () => {}
  });
  await writeGuestRecording({ dir: '/d', on: true, connectQmp });
  await writeGuestRecording({ dir: '/d', on: false, connectQmp });
  assert.deepEqual(written[0], ['guest-file-open', { path: GUEST_RECORDING_FILE, mode: 'w' }]);
  const contents = written
    .filter(([command]) => command === 'guest-file-write')
    .map(([, args]) => Buffer.from(args['buf-b64'], 'base64').toString());
  assert.deepEqual(contents, ['on\n', 'off\n']);
});

test('a tab closes its segment after 60 s of frames, and the next frame starts the next one', async (t) => {
  const { screencast, calls, make, tabDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0, 0) + frame(TAB, T0 + 30, 1));
  const recorder = make();
  await recorder.forward(ID);
  assert.equal(encodes(calls).length, 0);
  await appendFile(screencast, frame(TAB, T0 + 61, 2));
  await recorder.forward(ID);
  await recorder.idle();
  assert.equal(encodes(calls).length, 1);
  // The segment is in the video, nothing is left apart, and no MP4 yet as the recording goes on.
  assert.deepEqual(await readdir(tabDir(TAB)), ['frames', 'video.json', 'video.ts']);
  assert.equal(await video(tabDir(TAB)), `[${ms(T0)}]`);
  // The encoded JPEGs are gone, and the frame that starts the next segment stays.
  assert.deepEqual(await readdir(path.join(tabDir(TAB), 'frames')), [`${ms(T0 + 61)}.jpg`]);
  assert.equal(await readFile(path.join(tabDir(TAB), 'frames', `${ms(T0 + 61)}.jpg`), 'utf8'), 'jpeg-2');
});

test('the segment list sets each duration from the frame times', async (t) => {
  const { screencast, cdpLog, calls, machinesDir } = await setup(t);
  const lists = [];
  const recorder = createRecorder({
    machinesDir,
    runImpl: async (argv) => {
      calls.push(argv);
      if (argv.includes('libx264')) lists.push(await readFile(argv.at(argv.indexOf('-i') + 1), 'utf8'));
      await writeFile(argv.at(-1), 'video');
      return { code: 0, stdout: '', stderr: '' };
    },
    platform: 'darwin',
    encoder: 'libx264'
  });
  await writeFile(screencast, frame(TAB, T0, 0) + frame(TAB, T0 + 0.25, 1));
  await writeFile(cdpLog, event('tab-closed', T0 + 2, { tab: TAB }));
  await settle(recorder);
  assert.deepEqual(lists, [
    [
      'ffconcat version 1.0',
      `file frames/${ms(T0)}.jpg`,
      'option framerate 1000',
      'duration 0.250000',
      `file frames/${ms(T0 + 0.25)}.jpg`,
      'option framerate 1000',
      'duration 1.749000',
      `file frames/${ms(T0 + 0.25)}.jpg`,
      'option framerate 1000',
      'duration 0.001000',
      ''
    ].join('\n')
  ]);
});

test('tabs keep their own segments, and a stop closes them all', async (t) => {
  const { screencast, cdpLog, calls, make, tabDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0, 0) + frame(OTHER, T0 + 1, 1) + frame(TAB, T0 + 2, 2));
  await writeFile(cdpLog, event('recording-stopped', T0 + 3));
  const recorder = make();
  await settle(recorder);
  assert.equal(encodes(calls).length, 2);
  assert.equal(await video(tabDir(TAB)), `[${ms(T0)}]`);
  assert.equal(await video(tabDir(OTHER)), `[${ms(T0 + 1)}]`);
  assert.deepEqual(
    (await recorder.listRecordings(ID)).sort((a, b) => a.tab.localeCompare(b.tab)),
    [
      { tab: OTHER, seconds: 2, bytes: 16 },
      { tab: TAB, seconds: 3, bytes: 16 }
    ]
  );
  // With no MP4 yet, the size is that of video.ts.
  await unlink(path.join(tabDir(TAB), 'video.mp4'));
  assert.deepEqual(
    (await recorder.listRecordings(ID)).find((entry) => entry.tab === TAB),
    { tab: TAB, seconds: 3, bytes: 15 }
  );
});

test('a still page closes its segment on age while the VM runs, and its last frame starts the next', async (t) => {
  let running = false;
  const { screencast, calls, make, tabDir, setClock } = await setup(t, { isRunning: async () => running });
  await writeFile(screencast, frame(TAB, T0, 0));
  const recorder = make();
  await recorder.forward(ID);
  setClock(T0 + 90);
  // A suspended VM shows nothing new, so nothing is closed.
  await recorder.forward(ID);
  assert.equal(encodes(calls).length, 0);
  running = true;
  await recorder.forward(ID);
  await recorder.idle();
  assert.equal(encodes(calls).length, 1);
  const carried = path.join(tabDir(TAB), 'frames', `${ms(T0 + 90)}.jpg`);
  assert.deepEqual(await readdir(path.join(tabDir(TAB), 'frames')), [`${ms(T0 + 90)}.jpg`]);
  assert.equal(await readFile(carried, 'utf8'), 'jpeg-0');
  // Its mtime says when it was seen, for a recorder that starts later.
  assert.equal((await stat(carried)).mtimeMs, (T0 + 90) * 1000);
});

test('a new recorder goes on from the saved offsets and the frames that wait', async (t) => {
  const { screencast, cdpLog, calls, make, tabDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0, 0));
  await writeFile(cdpLog, event('tab-opened', T0, { tab: TAB }));
  await settle(make());
  await appendFile(screencast, frame(TAB, T0 + 1, 1));
  await appendFile(cdpLog, event('tab-closed', T0 + 2, { tab: TAB }));
  // The event is read, and waits for the next pass, when the app restarts.
  await make().forward(ID);
  const recorder = make();
  await settle(recorder);
  assert.equal(encodes(calls).length, 1);
  assert.deepEqual(await readdir(tabDir(TAB)), ['frames', 'video.json', 'video.mp4', 'video.ts']);
  assert.deepEqual(await readdir(path.join(tabDir(TAB), 'frames')), []);
});

test('frames keep their order when the guest clock goes back or two share a ms', async (t) => {
  const { screencast, make, tabDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0 + 1, 0) + frame(TAB, T0, 1) + frame(TAB, T0 + 1, 2));
  await make().forward(ID);
  const first = (T0 + 1) * 1000;
  assert.deepEqual(await readdir(path.join(tabDir(TAB), 'frames')), [
    `${first}.jpg`,
    `${first + 1}.jpg`,
    `${first + 2}.jpg`
  ]);
  assert.equal(await readFile(path.join(tabDir(TAB), 'frames', `${first + 1}.jpg`), 'utf8'), 'jpeg-1');
});

test('after a restart, a frame is named after the video, even when the guest clock went back', async (t) => {
  const { screencast, cdpLog, make, tabDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0 + 100, 0));
  await writeFile(cdpLog, event('recording-stopped', T0 + 101));
  const recorder = make();
  await settle(recorder);
  // Everything is encoded, so only video.json holds the last name.
  assert.deepEqual(await readdir(path.join(tabDir(TAB), 'frames')), []);
  await appendFile(screencast, frame(TAB, T0, 1));
  await appendFile(cdpLog, event('recording-stopped', T0 + 1));
  const again = make();
  await settle(again);
  assert.equal(await video(tabDir(TAB)), `[${ms(T0 + 100)}][${T0 * 1000 + 100_001}]`);
});

test('a new recorder encodes a segment list that an earlier one left', async (t) => {
  const { screencast, cdpLog, calls, make, tabDir, machinesDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0, 0));
  await writeFile(cdpLog, event('tab-closed', T0 + 1, { tab: TAB }));
  const failing = createRecorder({
    machinesDir,
    log: { warn: () => {} },
    runImpl: async () => ({ code: 1, stdout: '', stderr: 'no ffmpeg' }),
    platform: 'darwin',
    encoder: 'libx264'
  });
  await settle(failing);
  assert.ok((await readdir(tabDir(TAB))).includes(`${ms(T0)}.txt`));
  // A frame at the same ms comes after the listed one, and is not part of its segment.
  await appendFile(screencast, frame(TAB, T0, 1));
  await appendFile(cdpLog, event('tab-closed', T0 + 2, { tab: TAB }));
  const recorder = make();
  await settle(recorder);
  assert.equal(encodes(calls).length, 2);
  assert.equal(await video(tabDir(TAB)), `[${ms(T0)}][${T0 * 1000 + 1}]`);
  assert.deepEqual(await readdir(path.join(tabDir(TAB), 'frames')), []);
});

// A stand-in for ffmpeg that fails on the segments it names.
const failOn = (names) => async (argv) => {
  if (argv.includes('libx264') && names.has(path.basename(argv.at(-1), '.ts.part'))) {
    return { code: 1, stdout: '', stderr: 'No space left on device' };
  }
  if (argv.includes('ffmpeg')) await writeFile(argv.at(-1), `[${path.basename(argv.at(-1), '.ts.part')}]`);
  return { code: 0, stdout: '', stderr: '' };
};

test('a segment that failed to encode is tried again before a later one is appended', async (t) => {
  const { screencast, tabDir, machinesDir } = await setup(t);
  const failing = new Set([ms(T0)]);
  const recorder = createRecorder({
    machinesDir,
    log: { warn: () => {} },
    runImpl: failOn(failing),
    platform: 'darwin',
    encoder: 'libx264'
  });
  await writeFile(screencast, frame(TAB, T0, 0) + frame(TAB, T0 + 61, 1));
  await recorder.forward(ID);
  await recorder.idle();
  // The later segment waits for it.
  assert.ok(!(await readdir(tabDir(TAB))).includes('video.ts'));
  failing.clear();
  await appendFile(screencast, frame(TAB, T0 + 122, 2));
  await recorder.forward(ID);
  await recorder.idle();
  assert.equal(await video(tabDir(TAB)), `[${ms(T0)}][${ms(T0 + 61)}]`);
  assert.deepEqual((await videoState(tabDir(TAB))).last, ms(T0 + 61));
});

test('the last segment of a tab that failed to encode is tried again a minute later', async (t) => {
  const { screencast, cdpLog, calls, tabDir, machinesDir } = await setup(t);
  let clock = T0 + 2;
  const failing = new Set([ms(T0)]);
  const runImpl = failOn(failing);
  const recorder = createRecorder({
    machinesDir,
    log: { warn: () => {} },
    runImpl: async (argv) => {
      calls.push(argv);
      return runImpl(argv);
    },
    now: () => clock,
    platform: 'darwin',
    encoder: 'libx264'
  });
  await writeFile(screencast, frame(TAB, T0, 0));
  await writeFile(cdpLog, event('tab-closed', T0 + 1, { tab: TAB }));
  const remuxes = () => calls.filter((argv) => Array.isArray(argv) && argv.at(-1).endsWith('video.mp4.part'));
  await settle(recorder);
  assert.equal(encodes(calls).length, 1);
  assert.equal(remuxes().length, 0);
  failing.clear();
  // Not yet due.
  clock = T0 + 30;
  await recorder.forward(ID);
  await recorder.idle();
  assert.equal(encodes(calls).length, 1);
  clock = T0 + 63;
  await recorder.forward(ID);
  await recorder.idle();
  assert.equal(encodes(calls).length, 2);
  assert.equal(await video(tabDir(TAB)), `[${ms(T0)}]`);
  // The tab closed, so the retry also makes the MP4.
  assert.equal(remuxes().length, 1);
  clock = T0 + 130;
  await recorder.forward(ID);
  await recorder.idle();
  assert.equal(encodes(calls).length, 2);
});

test('a segment that fails to encode three times is dropped, and its time still counts', async (t) => {
  const { screencast, tabDir, machinesDir } = await setup(t);
  const warnings = [];
  const recorder = createRecorder({
    machinesDir,
    log: { warn: (message) => warnings.push(message) },
    runImpl: failOn(new Set([ms(T0)])),
    platform: 'darwin',
    encoder: 'libx264'
  });
  await writeFile(screencast, frame(TAB, T0, 0) + frame(TAB, T0 + 61, 1) + frame(TAB, T0 + 122, 2));
  await recorder.forward(ID);
  await appendFile(screencast, frame(TAB, T0 + 183, 3));
  await recorder.forward(ID);
  await recorder.idle();
  assert.equal(warnings.at(-1), 'RECORDING dropped a segment that failed to encode');
  // The first segment's frames are gone, and the video goes on after it.
  assert.equal(await video(tabDir(TAB)), `[${ms(T0 + 61)}][${ms(T0 + 122)}]`);
  assert.deepEqual(await readdir(path.join(tabDir(TAB), 'frames')), [`${ms(T0 + 183)}.jpg`]);
  // Each segment is one frame, cut to the longest gap of 60 s.
  assert.equal((await videoState(tabDir(TAB))).seconds, 180);
});

test('each segment is appended to the one video of its tab, and goes on from its end', async (t) => {
  const { screencast, cdpLog, calls, make, tabDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0, 0) + frame(TAB, T0 + 30, 1) + frame(TAB, T0 + 61, 2));
  await writeFile(cdpLog, event('tab-closed', T0 + 64, { tab: TAB }));
  const recorder = make();
  await settle(recorder);
  assert.deepEqual(offsets(calls), ['0.000000', '61.000000']);
  assert.deepEqual(await readdir(tabDir(TAB)), ['frames', 'video.json', 'video.mp4', 'video.ts']);
  assert.equal(await video(tabDir(TAB)), `[${ms(T0)}][${ms(T0 + 61)}]`);
  // The tab closed, so the MP4 holds it all.
  assert.deepEqual(await videoState(tabDir(TAB)), { seconds: 64, last: ms(T0 + 61), bytes: 30, mp4: 30 });
});

test('a segment that a crash left encoded or half appended is appended once', async (t) => {
  const { screencast, cdpLog, calls, make, tabDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0, 0));
  await writeFile(cdpLog, event('tab-closed', T0 + 1, { tab: TAB }));
  const recorder = make();
  await settle(recorder);
  // The next segment was encoded, and the app died while it appended it.
  const name = ms(T0 + 5);
  await mkdir(path.join(tabDir(TAB), 'frames'), { recursive: true });
  await writeFile(path.join(tabDir(TAB), 'frames', `${name}.jpg`), 'jpeg');
  await writeFile(path.join(tabDir(TAB), `${name}.txt`), concatList([{ ms: Number(name) }], T0 + 7));
  await writeFile(path.join(tabDir(TAB), `${name}.ts`), `[${name}]`);
  await appendFile(path.join(tabDir(TAB), 'video.ts'), `[${name.slice(0, 4)}`);
  const again = make();
  await again.forward(ID);
  await again.idle();
  assert.equal(encodes(calls).length, 1);
  assert.equal(await video(tabDir(TAB)), `[${ms(T0)}][${name}]`);
  // It died after the append was recorded: only the clean-up is left to do.
  await writeFile(path.join(tabDir(TAB), 'frames', `${name}.jpg`), 'jpeg');
  await writeFile(path.join(tabDir(TAB), `${name}.txt`), concatList([{ ms: Number(name) }], T0 + 7));
  const third = make();
  await third.forward(ID);
  await third.idle();
  assert.equal(encodes(calls).length, 1);
  assert.equal(await video(tabDir(TAB)), `[${ms(T0)}][${name}]`);
  assert.deepEqual(await readdir(tabDir(TAB)), ['frames', 'video.json', 'video.mp4', 'video.ts']);
  assert.deepEqual(await videoState(tabDir(TAB)), { seconds: 3, last: name, bytes: 30 });
});

test('the read part of screencast.rec is freed with a hole', async (t) => {
  const { screencast, calls, make } = await setup(t);
  const text = frame(TAB, T0, 0);
  await writeFile(screencast, text);
  await make().forward(ID);
  assert.deepEqual(
    calls.find((argv) => argv[0] === 'fallocate'),
    ['fallocate', '--punch-hole', '--offset', '0', '--length', String(Buffer.byteLength(text)), screencast]
  );
});

test('on macOS, the read part is freed with F_PUNCHHOLE, in whole blocks', async (t) => {
  const { screencast, calls, make } = await setup(t, { platform: 'darwin' });
  await writeFile(screencast, frame(TAB, T0, 0, 'x'.repeat(5000)));
  await make().forward(ID);
  const argv = calls.find((call) => call[0] === 'perl');
  assert.deepEqual(argv.slice(-2), [screencast, '4096']);
  assert.equal(punchArgs('darwin', screencast, 4095), null);
  assert.equal(punchArgs('freebsd', screencast, 8192), null);
});

test('the macOS punch frees the disk and keeps the size', { skip: process.platform !== 'darwin' }, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'punch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'screencast.rec');
  await writeFile(file, Buffer.alloc(4 << 20, 1));
  const before = await stat(file);
  const { code, stderr } = await run(punchArgs('darwin', file, 3 << 20));
  assert.equal(code, 0, stderr);
  const after = await stat(file);
  assert.equal(after.size, before.size);
  assert.ok(after.blocks < before.blocks);
  assert.equal((await readFile(file)).at(-1), 1);
});

test('a cut last line of cdp.log waits for the next pass', async (t) => {
  const { screencast, cdpLog, calls, make } = await setup(t);
  const closed = event('tab-closed', T0 + 1, { tab: TAB });
  await writeFile(screencast, frame(TAB, T0, 0));
  await writeFile(cdpLog, closed.slice(0, 10));
  const recorder = make();
  await settle(recorder);
  assert.equal(encodes(calls).length, 0);
  await appendFile(cdpLog, closed.slice(10));
  await settle(recorder);
  assert.equal(encodes(calls).length, 1);
});

test('an event waits for the frames that the guest wrote before it', async (t) => {
  const { screencast, cdpLog, make, tabDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0, 0));
  // The tab closed, and its last frame is not on disk yet.
  await writeFile(cdpLog, event('tab-closed', T0 + 2, { tab: TAB }));
  const recorder = make();
  await recorder.forward(ID);
  await appendFile(screencast, frame(TAB, T0 + 1, 1));
  await settle(recorder);
  assert.equal(await video(tabDir(TAB)), `[${ms(T0)}]`);
  assert.deepEqual(await readdir(path.join(tabDir(TAB), 'frames')), []);
  assert.equal((await videoState(tabDir(TAB))).seconds, 2);
});

test('a browser that stops while its segments wait to encode leaves no warning', async (t) => {
  const { screencast, cdpLog, machinesDir } = await setup(t);
  const warnings = [];
  const encoded = [];
  let release = () => {};
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const recorder = createRecorder({
    machinesDir,
    log: { warn: (...args) => warnings.push(args), info: () => {} },
    // ffmpeg is busy on the first segment when the browser stops.
    runImpl: async (argv) => {
      encoded.push(argv);
      await held;
      return { code: 1, stdout: '', stderr: 'No such file or directory' };
    },
    platform: 'darwin',
    encoder: 'libx264'
  });
  await writeFile(screencast, frame(TAB, T0, 0) + frame(OTHER, T0, 1));
  await writeFile(cdpLog, event('recording-stopped', T0 + 1));
  await recorder.forward(ID);
  await recorder.forward(ID);
  await recorder.forget(ID, () => rm(path.join(machinesDir, ID), { recursive: true, force: true }));
  release();
  await recorder.idle();
  // The second segment never starts, and the first one's failure is no news.
  assert.equal(encoded.length, 1);
  assert.deepEqual(warnings, []);
});

test('a pass that comes while a browser is forgotten never writes its dir again', async (t) => {
  const { screencast, make, machinesDir } = await setup(t);
  const recorder = make();
  await writeFile(screencast, frame(TAB, T0, 0));
  await recorder.forward(ID);
  await appendFile(screencast, frame(TAB, T0 + 1, 1));
  let late = Promise.resolve();
  await recorder.forget(ID, async () => {
    // A poll tick, while the dir goes.
    late = recorder.forward(ID);
    await rm(path.join(machinesDir, ID), { recursive: true, force: true });
  });
  await late;
  await recorder.idle();
  assert.deepEqual(await readdir(machinesDir), []);
});

test('forget passes on a failure to remove the dir', async (t) => {
  const { make } = await setup(t);
  await assert.rejects(
    make().forget(ID, async () => {
      throw new Error('EBUSY');
    }),
    /EBUSY/
  );
});

test('stop waits for the segment being encoded, and leaves the rest on disk', async (t) => {
  const { screencast, cdpLog, tabDir, machinesDir } = await setup(t);
  const encoded = [];
  let release = () => {};
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const recorder = createRecorder({
    machinesDir,
    log: { warn: () => {} },
    runImpl: async (argv) => {
      encoded.push(argv);
      await held;
      await writeFile(argv.at(-1), 'ts');
      return { code: 0, stdout: '', stderr: '' };
    },
    platform: 'darwin',
    encoder: 'libx264'
  });
  await writeFile(screencast, frame(TAB, T0, 0) + frame(OTHER, T0, 1));
  await writeFile(cdpLog, event('recording-stopped', T0 + 1));
  await recorder.forward(ID);
  await recorder.forward(ID);
  const stopped = recorder.stop();
  release();
  await stopped;
  // The other tab's list waits for the next start.
  assert.equal(encoded.length, 1);
  const waiting = [...(await readdir(tabDir(TAB))), ...(await readdir(tabDir(OTHER)))];
  assert.equal(waiting.filter((name) => name.endsWith('.txt')).length, 1);
});

const mp4s = (calls) => calls.filter((argv) => Array.isArray(argv) && argv.at(-1).endsWith('video.mp4.part'));

test('the MP4 is made when the recording stops or the tab closes, and not before', async (t) => {
  const { screencast, cdpLog, calls, make, tabDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0, 0) + frame(TAB, T0 + 30, 1) + frame(TAB, T0 + 61, 2));
  const recorder = make();
  await recorder.forward(ID);
  // A segment closed as it reached 60 s, and the recording goes on.
  await recorder.idle();
  assert.equal(encodes(calls).length, 1);
  assert.equal(mp4s(calls).length, 0);
  await appendFile(cdpLog, event('tab-closed', T0 + 62, { tab: TAB }));
  await settle(recorder);
  assert.equal(mp4s(calls).length, 1);
  const remux = mp4s(calls)[0];
  assert.ok(!remux.includes('libx264'));
  assert.equal(remux[remux.indexOf('-i') + 1], path.join(tabDir(TAB), 'video.ts'));
  // A still page leaves gaps of up to a minute, which ffmpeg must keep.
  assert.ok(Number(remux[remux.indexOf('-dts_delta_threshold') + 1]) > 60);
  // A download takes it as it is.
  assert.equal(await recorder.exportRecording(ID, TAB), path.join(tabDir(TAB), 'video.mp4'));
  assert.equal(mp4s(calls).length, 1);
});

test('exportRecording makes the MP4 again once more is appended', async (t) => {
  const { calls, make, tabDir } = await setup(t);
  await mkdir(tabDir(TAB), { recursive: true });
  await writeFile(path.join(tabDir(TAB), 'video.ts'), 'abcd');
  await writeFile(path.join(tabDir(TAB), 'video.mp4'), 'old');
  // The MP4 holds the first 2 bytes, and 2 more were appended since.
  await writeFile(path.join(tabDir(TAB), 'video.json'), JSON.stringify({ bytes: 4, seconds: 9, last: ms(T0), mp4: 2 }));
  const recorder = make();
  // An out-of-date MP4 says nothing of the size, so it is that of video.ts.
  assert.deepEqual(await recorder.listRecordings(ID), [{ tab: TAB, seconds: 9, bytes: 4 }]);
  assert.equal(await recorder.exportRecording(ID, TAB), path.join(tabDir(TAB), 'video.mp4'));
  assert.equal(mp4s(calls).length, 1);
  assert.deepEqual(await recorder.listRecordings(ID), [{ tab: TAB, seconds: 9, bytes: 16 }]);
  assert.notEqual(await readFile(path.join(tabDir(TAB), 'video.mp4'), 'utf8'), 'old');
  assert.equal((await videoState(tabDir(TAB))).mp4, 4);
  // Now it holds them all, and is taken as it is.
  await recorder.exportRecording(ID, TAB);
  assert.equal(mp4s(calls).length, 1);
});

test('exportRecording makes an MP4 of whole segments, with what a crashed append left cut', async (t) => {
  const { calls, make, tabDir } = await setup(t);
  await mkdir(tabDir(TAB), { recursive: true });
  // A crashed append left bytes that video.json does not count.
  await writeFile(path.join(tabDir(TAB), 'video.ts'), 'abcdef');
  await writeFile(path.join(tabDir(TAB), 'video.json'), JSON.stringify({ bytes: 4, seconds: 9, last: ms(T0) }));
  const recorder = make();
  const output = await recorder.exportRecording(ID, TAB);
  assert.equal(output, path.join(tabDir(TAB), 'video.mp4'));
  assert.equal(await video(tabDir(TAB)), 'abcd');
  assert.equal(mp4s(calls).length, 1);
  assert.equal(await recorder.exportRecording(ID, OTHER), null);
  assert.equal(await recorder.exportRecording(ID, '../x'), null);
  assert.equal(await recorder.exportRecording('../x', TAB), null);
});
