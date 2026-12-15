import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  GUEST_RECORDING_FILE,
  createRecorder,
  parseScreencast,
  parseScreencastHeader,
  writeGuestRecording
} from './recording.js';

const ID = 'br-1';
const TAB = '59A16104BA948F25216FA9A2A38B4945';
const OTHER = '1EE445F1C72D982DC09E29CB46A1CFB3';
const T0 = 1796724000;
// The name of a frame at that time.
const ms = (seconds) => String(Math.round(seconds * 1000));
const jpeg = (n) => `jpeg-${n}`;

// A frame's header line, then its JPEG, raw, and a newline.
const frame = (tab, at, n = 0, data = jpeg(n)) =>
  `${JSON.stringify({ tab, ts: at, bytes: Buffer.byteLength(data) })}\n${data}\n`;

const setup = async (t, options = {}) => {
  const root = await mkdtemp(path.join(tmpdir(), 'recording-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const machinesDir = path.join(root, 'machines');
  await mkdir(path.join(machinesDir, ID), { recursive: true });
  const screencast = path.join(machinesDir, ID, 'screencast.rec');
  await writeFile(screencast, '');
  const calls = [];
  const log = { warn: (...args) => calls.push(['warn', ...args]), info: () => {} };
  // A stand-in for fallocate.
  const runImpl = async (argv) => {
    calls.push(argv);
    return { code: 0, stdout: '', stderr: '' };
  };
  const make = () => createRecorder({ machinesDir, log, runImpl, platform: 'linux', punchBytes: 1, ...options });
  return {
    machinesDir,
    screencast,
    calls,
    make,
    tabDir: (tab) => path.join(machinesDir, ID, 'recording', tab)
  };
};

const frames = async (dir) => {
  const names = await readdir(path.join(dir, 'frames'));
  return Promise.all(names.map(async (name) => [name, await readFile(path.join(dir, 'frames', name), 'utf8')]));
};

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

test('each frame of a tab is saved as a JPEG named by its time', async (t) => {
  const { screencast, make, tabDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0, 0) + frame(OTHER, T0 + 1, 1) + frame(TAB, T0 + 2.5, 2));
  await make().forward(ID);
  assert.deepEqual(await frames(tabDir(TAB)), [
    [`${ms(T0)}.jpg`, 'jpeg-0'],
    [`${ms(T0 + 2.5)}.jpg`, 'jpeg-2']
  ]);
  assert.deepEqual(await frames(tabDir(OTHER)), [[`${ms(T0 + 1)}.jpg`, 'jpeg-1']]);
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

test('a new recorder goes on from the saved offset, after the frames it has', async (t) => {
  const { screencast, make, tabDir } = await setup(t);
  await writeFile(screencast, frame(TAB, T0 + 1, 0));
  await make().forward(ID);
  // The guest clock went back, and a crash left half a frame.
  await writeFile(path.join(tabDir(TAB), 'frames', `${ms(T0 + 5)}.jpg.part`), 'jpe');
  await appendFile(screencast, frame(TAB, T0, 1));
  await make().forward(ID);
  assert.deepEqual(await frames(tabDir(TAB)), [
    [`${ms(T0 + 1)}.jpg`, 'jpeg-0'],
    [`${(T0 + 1) * 1000 + 1}.jpg`, 'jpeg-1']
  ]);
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

test('a cut last frame waits for the next pass', async (t) => {
  const { screencast, make, tabDir } = await setup(t);
  const whole = frame(TAB, T0, 0);
  const next = frame(TAB, T0 + 1, 1);
  await writeFile(screencast, whole + next.slice(0, 50));
  const recorder = make();
  await recorder.forward(ID);
  assert.equal((await frames(tabDir(TAB))).length, 1);
  await appendFile(screencast, next.slice(50));
  await recorder.forward(ID);
  assert.equal((await frames(tabDir(TAB))).length, 2);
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
