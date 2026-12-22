import test from 'node:test';
import assert from 'node:assert/strict';
import { RANGES, fillBuckets, formatBytes, layoutChart, niceStep, readRange, usageWindow } from './chart.js';

const MINUTE_MS = 60 * 1000;
const NOW = Date.UTC(2026, 11, 15, 10, 30, 20);

test('formatBytes uses decimal units with a few digits', () => {
  for (const [bytes, text] of [
    [0, '0 B'],
    [999, '999 B'],
    [1000, '1 kB'],
    [1234, '1.23 kB'],
    [12_345, '12.3 kB'],
    [123_456, '123 kB'],
    [5_500_000, '5.5 MB'],
    [2e9, '2 GB'],
    [3e15, '3 PB'],
    [3e18, '3000 PB']
  ]) {
    assert.equal(formatBytes(bytes), text);
  }
});

test('readRange falls back to 24 hours', () => {
  assert.equal(readRange('1h'), '1h');
  assert.equal(readRange('7d'), '7d');
  assert.equal(readRange('toString'), '24h');
  assert.equal(readRange(undefined), '24h');
});

test('usageWindow ends with the current bucket', () => {
  assert.deepEqual(usageWindow({ now: NOW, range: '1h' }), {
    from: Date.UTC(2026, 11, 15, 9, 31),
    to: Date.UTC(2026, 11, 15, 10, 31)
  });
  assert.deepEqual(usageWindow({ now: NOW, range: '7d' }).to, Date.UTC(2026, 11, 15, 10, 40));
});

test('fillBuckets has every bucket of the window, with zero where there was no traffic', () => {
  const { from, to } = usageWindow({ now: NOW, range: '1h' });
  const buckets = fillBuckets({
    rows: [{ timestamp: from + MINUTE_MS, rxBytes: 5, txBytes: 1 }],
    from,
    to,
    range: '1h'
  });
  assert.equal(buckets.length, 60);
  assert.deepEqual(buckets.slice(0, 2), [
    { timestamp: from, rxBytes: 0, txBytes: 0 },
    { timestamp: from + MINUTE_MS, rxBytes: 5, txBytes: 1 }
  ]);
  assert.equal(buckets.at(-1)?.timestamp, to - MINUTE_MS);
  for (const [range, { ms, bucketMs }] of Object.entries(RANGES)) {
    const w = usageWindow({ now: NOW, range });
    assert.equal(fillBuckets({ rows: [], ...w, range }).length, ms / bucketMs);
  }
});

test('niceStep rounds up to 1, 2, 2.5, or 5 times a power of ten', () => {
  assert.deepEqual([0.7, 1, 1.5, 2.2, 3, 7, 12, 240_000].map(niceStep), [1, 1, 2, 2.5, 5, 10, 20, 250_000]);
});

test('layoutChart scales both lines on one axis from zero', () => {
  const { from, to } = usageWindow({ now: NOW, range: '1h' });
  const buckets = fillBuckets({ rows: [{ timestamp: from, rxBytes: 3_500_000, txBytes: 100 }], from, to, range: '1h' });
  const chart = layoutChart({ buckets, from, to, range: '1h' });
  assert.deepEqual(
    chart.yTicks.map((t) => t.label),
    ['0 B', '1 MB', '2 MB', '3 MB', '4 MB']
  );
  assert.equal(chart.yTicks[0].y, chart.plot.bottom);
  assert.equal(chart.yTicks.at(-1)?.y, chart.plot.top);
  assert.equal(chart.rxPath.split('L').length, 60);
  assert.match(chart.rxPath, /^M\d/);
  assert.equal(chart.xTicks.length, 6);
  assert.equal(chart.xTicks[0].label, '09:40');
});

test('layoutChart keeps the end labels apart and inside the plot', () => {
  const { from, to } = usageWindow({ now: NOW, range: '1h' });
  const idle = layoutChart({ buckets: fillBuckets({ rows: [], from, to, range: '1h' }), from, to, range: '1h' });
  assert.ok(idle.txLabelY - idle.rxLabelY >= 16);
  assert.ok(idle.txLabelY <= idle.plot.bottom);
  const last = to - MINUTE_MS;
  const busy = layoutChart({
    buckets: fillBuckets({ rows: [{ timestamp: last, rxBytes: 10, txBytes: 1000 }], from, to, range: '1h' }),
    from,
    to,
    range: '1h'
  });
  // Sent is the bigger one, so it is on top.
  assert.ok(busy.rxLabelY - busy.txLabelY >= 16);
  assert.ok(busy.txLabelY >= busy.plot.top);
});
