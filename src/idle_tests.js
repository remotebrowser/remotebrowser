import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseIdle,
  createIdleSweeper,
  touchBrowser,
  clientConnected,
  clientDisconnected,
  resetIdleState
} from './idle.js';

test.beforeEach(() => resetIdleState());

test('parseIdle accepts seconds and simple durations', () => {
  assert.deepEqual(parseIdle({ after: 60, action: 'suspend' }), { idle: { after: 60, action: 'suspend' } });
  assert.deepEqual(parseIdle({ after: '30m', action: 'terminate' }).idle, { after: 1800, action: 'terminate' });
  assert.deepEqual(parseIdle({ after: '2h', action: 'suspend' }).idle, { after: 7200, action: 'suspend' });
  assert.deepEqual(parseIdle({ after: '45s', action: 'suspend' }).idle.after, 45);
});

test('parseIdle refuses anything else', () => {
  for (const value of [
    null,
    'suspend',
    [],
    {},
    { after: 60 },
    { after: 60, action: 'delete' },
    { after: 60, action: 'Suspend' },
    { after: 29, action: 'suspend' },
    { after: '5s', action: 'suspend' },
    { after: 0, action: 'suspend' },
    { after: -60, action: 'suspend' },
    { after: 60.5, action: 'suspend' },
    { after: '8d', action: 'suspend' },
    { after: '1w', action: 'suspend' },
    { after: '30', action: 'suspend' },
    { after: 'soon', action: 'suspend' },
    { after: 60, action: 'suspend', extra: 1 }
  ]) {
    assert.ok(parseIdle(value).error, JSON.stringify(value));
  }
});

const setup = ({ browsers, suspendResult = { data: true }, busy = new Set() }) => {
  let clock = 1_000_000;
  const acts = [];
  const sweeper = createIdleSweeper({
    list: async () => ({ data: browsers }),
    suspend: async (browser) => {
      acts.push(['suspend', browser.publicId]);
      return suspendResult;
    },
    terminate: async (browser) => {
      acts.push(['terminate', browser.publicId]);
      return { data: true };
    },
    isBusy: (id) => busy.has(id),
    now: () => clock
  });
  return {
    sweeper,
    acts,
    advance: (seconds) => {
      clock += seconds * 1000;
    }
  };
};

const browser = (action, overrides = {}) => ({
  publicId: 'B1',
  internalBrowserId: 'Q1',
  status: 'running',
  workspaceId: 1,
  idle: { after: 60, action },
  ...overrides
});

test('a browser without an idle policy is never listed, so nothing happens', async () => {
  const { sweeper, acts, advance } = setup({ browsers: [] });
  await sweeper.sweep();
  advance(100000);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
});

test('suspends a browser once it has been idle for the set time, and not before', async () => {
  const { sweeper, acts, advance } = setup({ browsers: [browser('suspend')] });
  await sweeper.sweep();
  advance(59);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
  advance(1);
  await sweeper.sweep();
  assert.deepEqual(acts, [['suspend', 'B1']]);
});

test('terminates a browser after the idle time', async () => {
  const { sweeper, acts, advance } = setup({ browsers: [browser('terminate')] });
  await sweeper.sweep();
  advance(61);
  await sweeper.sweep();
  assert.deepEqual(acts, [['terminate', 'B1']]);
});

test('a connected client keeps the browser alive, and the clock restarts when it leaves', async () => {
  const { sweeper, acts, advance } = setup({ browsers: [browser('terminate')] });
  await sweeper.sweep();
  clientConnected('Q1');
  advance(3600);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
  clientDisconnected('Q1', 1_000_000 + 3600_000);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
  advance(59);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
  advance(2);
  await sweeper.sweep();
  assert.deepEqual(acts, [['terminate', 'B1']]);
});

test('two clients: the browser stays connected until both have left', async () => {
  const { sweeper, acts, advance } = setup({ browsers: [browser('suspend')] });
  clientConnected('Q1');
  clientConnected('Q1');
  clientDisconnected('Q1');
  advance(3600);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
});

test('activity restarts the idle clock', async () => {
  const { sweeper, acts, advance } = setup({ browsers: [browser('suspend')] });
  await sweeper.sweep();
  advance(50);
  touchBrowser('Q1', 1_000_000 + 50_000);
  advance(50);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
  advance(11);
  await sweeper.sweep();
  assert.deepEqual(acts, [['suspend', 'B1']]);
});

test('a restart restarts the clock: a browser seen for the first time is not idle yet', async () => {
  const { sweeper, acts, advance } = setup({ browsers: [browser('terminate')] });
  advance(100000);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
});

test('leaves a browser that is not running, or is busy, alone', async () => {
  const busy = new Set(['Q3']);
  const { sweeper, acts, advance } = setup({
    browsers: [
      browser('terminate', { publicId: 'B1', internalBrowserId: 'Q1', status: 'suspended' }),
      browser('terminate', { publicId: 'B2', internalBrowserId: 'Q2', status: 'starting' }),
      browser('terminate', { publicId: 'B3', internalBrowserId: 'Q3' })
    ],
    busy
  });
  await sweeper.sweep();
  advance(1000);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
});

test('a failed suspend is not followed by a terminate, and is tried again only after another idle period', async () => {
  const { sweeper, acts, advance } = setup({
    browsers: [browser('suspend')],
    suspendResult: { error: 'QMP_FAILED' }
  });
  await sweeper.sweep();
  advance(61);
  await sweeper.sweep();
  assert.deepEqual(acts, [['suspend', 'B1']]);
  advance(10);
  await sweeper.sweep();
  assert.deepEqual(acts, [['suspend', 'B1']]);
  advance(60);
  await sweeper.sweep();
  assert.deepEqual(acts, [
    ['suspend', 'B1'],
    ['suspend', 'B1']
  ]);
});

test('an action that throws, or a failing list, does not break the sweep', async () => {
  let clock = 0;
  const acts = [];
  let fail = true;
  const sweeper = createIdleSweeper({
    list: async () =>
      fail
        ? { error: 'DB_DOWN' }
        : { data: [browser('suspend'), browser('suspend', { publicId: 'B2', internalBrowserId: 'Q2' })] },
    suspend: async (b) => {
      if (b.publicId === 'B1') throw new Error('boom');
      acts.push(b.publicId);
      return { data: true };
    },
    terminate: async () => ({ data: true }),
    isBusy: () => false,
    now: () => clock
  });
  await sweeper.sweep();
  fail = false;
  await sweeper.sweep();
  clock += 61_000;
  await sweeper.sweep();
  assert.deepEqual(acts, ['B2']);
});

test('logs one line per action, and nothing when nothing is idle', async () => {
  const { consola } = await import('consola/basic');
  const lines = [];
  const original = consola.info;
  consola.info = (...args) => lines.push(args);
  try {
    const { sweeper, advance } = setup({ browsers: [browser('suspend')] });
    await sweeper.sweep();
    await sweeper.sweep();
    assert.equal(lines.length, 0);
    advance(61);
    await sweeper.sweep();
    assert.equal(lines.length, 1);
    assert.equal(lines[0][1]['idle.action'], 'suspend');
    assert.equal(lines[0][1]['idle.seconds'], 61);
    assert.equal(lines[0][1]['browser.public_id'], 'B1');
  } finally {
    consola.info = original;
  }
});
