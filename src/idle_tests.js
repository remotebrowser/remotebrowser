import test from 'node:test';
import assert from 'node:assert/strict';
import {
  holdBrowser,
  isConnected,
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

const setup = ({ browsers, suspendResult = { data: true }, busy = new Set(), claim, local = true }) => {
  const claims = [];
  const releases = [];
  const tokens = [];
  let clock = 1_000_000;
  const acts = [];
  const sweeper = createIdleSweeper({
    list: async () => ({ data: browsers }),
    claim:
      claim ??
      (async (b, idle) => {
        claims.push([b.publicId, idle]);
        return { data: 'token-1' };
      }),
    release: async (b, token) => {
      releases.push(b.publicId);
      tokens.push(token);
      return { data: true };
    },
    isLocal: async () => ({ data: local }),
    suspend: async (b) => {
      acts.push(['suspend', b.publicId]);
      return suspendResult;
    },
    terminate: async (b) => {
      acts.push(['terminate', b.publicId]);
      return { data: true };
    },
    isBusy: (id) => busy.has(id),
    now: () => clock
  });
  return {
    sweeper,
    acts,
    claims,
    releases,
    tokens,
    busy,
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
    claim: async () => ({ data: true }),
    release: async () => ({ data: true }),
    isLocal: async () => ({ data: true }),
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

test('claims the row with the decided policy, acts only when the claim succeeds, and releases it after', async () => {
  const { sweeper, acts, claims, releases, tokens, advance } = setup({ browsers: [browser('terminate')] });
  await sweeper.sweep();
  advance(61);
  await sweeper.sweep();
  assert.deepEqual(claims, [['B1', { after: 60, action: 'terminate' }]]);
  assert.deepEqual(acts, [['terminate', 'B1']]);
  assert.deepEqual(releases, ['B1']);
  assert.deepEqual(tokens, ['token-1']);
});

test('does not act when the claim is refused, because the policy was cleared or changed elsewhere', async () => {
  const { sweeper, acts, releases, advance } = setup({
    browsers: [browser('terminate')],
    claim: async () => ({ data: false })
  });
  await sweeper.sweep();
  advance(61);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
  assert.deepEqual(releases, []);
});

test('does not act when the claim fails', async () => {
  const { sweeper, acts, advance } = setup({
    browsers: [browser('terminate')],
    claim: async () => ({ error: 'DB_DOWN' })
  });
  await sweeper.sweep();
  advance(61);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
});

test('a client that connects while the claim is awaited stops the action and releases the claim', async () => {
  const { sweeper, acts, releases, advance } = setup({
    browsers: [browser('terminate')],
    claim: async () => {
      clientConnected('Q1');
      return { data: true };
    }
  });
  await sweeper.sweep();
  advance(61);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
  assert.deepEqual(releases, ['B1']);
});

test('an operation that begins while the claim is awaited stops the action', async () => {
  const busy = new Set();
  const { sweeper, acts, releases, advance } = setup({
    browsers: [browser('suspend')],
    busy,
    claim: async () => {
      busy.add('Q1');
      return { data: true };
    }
  });
  await sweeper.sweep();
  advance(61);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
  assert.deepEqual(releases, ['B1']);
});

test('the claim is released after a failed or throwing action too', async () => {
  const failed = setup({ browsers: [browser('suspend')], suspendResult: { error: 'QMP_FAILED' } });
  await failed.sweeper.sweep();
  failed.advance(61);
  await failed.sweeper.sweep();
  assert.deepEqual(failed.releases, ['B1']);
  resetIdleState();
  let released = 0;
  let clock = 0;
  const sweeper = createIdleSweeper({
    list: async () => ({ data: [browser('suspend')] }),
    claim: async () => ({ data: true }),
    release: async () => {
      released += 1;
      return { data: true };
    },
    isLocal: async () => ({ data: true }),
    suspend: async () => {
      throw new Error('boom');
    },
    terminate: async () => ({ data: true }),
    isBusy: () => false,
    now: () => clock
  });
  await sweeper.sweep();
  clock += 61_000;
  await sweeper.sweep();
  assert.equal(released, 1);
});

test('only a browser whose VM is on this host is acted on', async () => {
  const { sweeper, acts, advance } = setup({ browsers: [browser('terminate')], local: false });
  await sweeper.sweep();
  advance(1000);
  await sweeper.sweep();
  assert.deepEqual(acts, []);
});

test('an invalid stored policy is skipped, logged once per browser, and never stops the sweep', async () => {
  const { consola } = await import('consola/basic');
  const warnings = [];
  const original = consola.warn;
  consola.warn = (...args) => warnings.push(args);
  try {
    const { sweeper, acts, advance } = setup({
      browsers: [
        browser('wipe', { idle: { after: 60, action: 'wipe' } }),
        browser('suspend', { publicId: 'B2', internalBrowserId: 'Q2', idle: { after: 1, action: 'suspend' } }),
        browser('suspend', { publicId: 'B3', internalBrowserId: 'Q3', idle: [] }),
        browser('suspend', { publicId: 'B4', internalBrowserId: 'Q4' })
      ]
    });
    await sweeper.sweep();
    advance(1000);
    await sweeper.sweep();
    assert.deepEqual(acts, [['suspend', 'B4']]);
    assert.equal(warnings.length, 3);
  } finally {
    consola.warn = original;
  }
});

test('a stopped sweeper acts on nothing, even when stopped while the list was awaited', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let acted = false;
  let clock = 0;
  const sweeper = createIdleSweeper({
    list: async () => {
      await gate;
      return { data: [browser('terminate')] };
    },
    claim: async () => ({ data: true }),
    release: async () => ({ data: true }),
    isLocal: async () => ({ data: true }),
    suspend: async () => ({ data: true }),
    terminate: async () => {
      acted = true;
      return { data: true };
    },
    isBusy: () => false,
    now: () => clock
  });
  const running = sweeper.sweep();
  const stopping = sweeper.stop();
  clock += 1_000_000;
  release();
  await Promise.all([running, stopping]);
  await sweeper.sweep();
  assert.equal(acted, false);
});

test('holdBrowser counts as connected while it runs, and restarts the clock when it ends', async () => {
  let during;
  await holdBrowser('Q9', async () => {
    during = isConnected('Q9');
  });
  assert.equal(during, true);
  assert.equal(isConnected('Q9'), false);
  await assert.rejects(
    holdBrowser('Q9', async () => {
      throw new Error('boom');
    })
  );
  assert.equal(isConnected('Q9'), false);
});

test('parseIdle refuses an empty-string key', () => {
  assert.ok(parseIdle({ 'after': 60, 'action': 'suspend', '': 1 }).error);
});

test('keeps the claim fresh with its token while a long action runs, and stops when it ends', async () => {
  const refreshed = [];
  let clock = 0;
  const sweeper = createIdleSweeper({
    list: async () => ({ data: [browser('suspend')] }),
    claim: async () => ({ data: 'tok' }),
    refresh: async (b, token) => {
      refreshed.push(token);
      return { data: true };
    },
    release: async () => ({ data: true }),
    isLocal: async () => ({ data: true }),
    suspend: async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return { data: true };
    },
    terminate: async () => ({ data: true }),
    isBusy: () => false,
    refreshInterval: 10,
    now: () => clock
  });
  await sweeper.sweep();
  clock += 61_000;
  await sweeper.sweep();
  const during = refreshed.length;
  assert.ok(during >= 2);
  assert.ok(refreshed.every((token) => token === 'tok'));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(refreshed.length, during);
});

test('a claim that fails backs off for a full idle period instead of retrying every sweep', async () => {
  let tries = 0;
  const { sweeper, advance } = setup({
    browsers: [browser('terminate')],
    claim: async () => {
      tries += 1;
      return { error: 'DB_DOWN' };
    }
  });
  await sweeper.sweep();
  advance(61);
  await sweeper.sweep();
  advance(10);
  await sweeper.sweep();
  advance(10);
  await sweeper.sweep();
  assert.equal(tries, 1);
  advance(60);
  await sweeper.sweep();
  assert.equal(tries, 2);
});
