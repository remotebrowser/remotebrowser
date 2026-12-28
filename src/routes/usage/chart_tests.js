import test from 'node:test';
import assert from 'node:assert/strict';
import { RANGES, fillBuckets, formatBytes, layoutChart, niceStep, readRange, usageWindow } from './chart.js';

const MINUTE_MS = 60 * 1000;
const NOW = Date.UTC(2026, 11, 15, 10, 30, 20);

test('formatBytes rounds up to a whole kB, in decimal units with a few digits', () => {
  for (const [bytes, text] of [
    [0, '0 kB'],
    [1, '1 kB'],
    [999, '1 kB'],
    [1000, '1 kB'],
    [1001, '2 kB'],
    [12_345, '13 kB'],
    [123_456, '124 kB'],
    [999_001, '1 MB'],
    [1_234_000, '1.23 MB'],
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
  assert.deepEqual(usageWindow({ now: NOW, range: '7d' }).to, Date.UTC(2026, 11, 15, 12, 0));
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

const layoutHour = (rows) => {
  const { from, to } = usageWindow({ now: NOW, range: '1h' });
  const at = rows.map((row, i) => ({ timestamp: from + i * MINUTE_MS, ...row }));
  return layoutChart({ buckets: fillBuckets({ rows: at, from, to, range: '1h' }), from, to, range: '1h' });
};

// Read positions back from the path, to check the layout.
const partsOf = (path) =>
  [...path.matchAll(/M[\d.]+ ([\d.]+)([^Z]*)Z/g)].map(([, bottom, rest]) => ({
    bottom: Number(bottom),
    top: Number(/^V([\d.]+)H/.exec(rest)?.[1] ?? /^V[\d.]+Q[\d.]+ ([\d.]+)/.exec(rest)?.[1])
  }));

test('layoutChart scales the y axis to the sum of both directions', () => {
  const chart = layoutHour([{ rxBytes: 2_000_000, txBytes: 1_500_000 }]);
  assert.deepEqual(
    chart.yTicks.map((t) => t.label),
    ['0 kB', '1 MB', '2 MB', '3 MB', '4 MB']
  );
  assert.equal(chart.yTicks[0].y, chart.plot.bottom);
  assert.equal(chart.yTicks.at(-1)?.y, chart.plot.top);
  assert.equal(chart.xTicks.length, 6);
  assert.equal(chart.xTicks[0].label, '09:40');
});

test('layoutChart keeps the y axis on whole kB', () => {
  const labels = (rxBytes) => layoutHour([{ rxBytes, txBytes: 0 }]).yTicks.map((t) => t.label);
  assert.deepEqual(labels(0), ['0 kB', '1 kB']);
  assert.deepEqual(labels(300), ['0 kB', '1 kB']);
  assert.deepEqual(labels(9000), ['0 kB', '5 kB', '10 kB']);
});

test('layoutChart stacks sent on top of received, with a gap between them', () => {
  const chart = layoutHour([{ rxBytes: 2_000_000, txBytes: 2_000_000 }]);
  const [rx] = partsOf(chart.rxPath);
  const [tx] = partsOf(chart.txPath);
  assert.deepEqual(rx, { bottom: chart.plot.bottom, top: (chart.plot.top + chart.plot.bottom) / 2 });
  assert.deepEqual(tx, { bottom: rx.top - 2, top: chart.plot.top });
});

test('layoutChart draws a bar only for a bucket with traffic, at least a pixel high', () => {
  const idle = layoutHour([]);
  assert.equal(idle.rxPath + idle.txPath, '');

  const chart = layoutHour([
    { rxBytes: 1e9, txBytes: 0 },
    { rxBytes: 1, txBytes: 0 },
    { rxBytes: 0, txBytes: 1e9 }
  ]);
  const rx = partsOf(chart.rxPath);
  assert.equal(rx.length, 2);
  assert.equal(rx[1].bottom - rx[1].top, 1);
  // With nothing received, sent starts at the axis.
  assert.deepEqual(partsOf(chart.txPath), [{ bottom: chart.plot.bottom, top: chart.plot.top }]);
});
