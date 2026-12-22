// Computed on the server so the chart needs no script; public/usage-chart.js only adds the hover readout.

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// A week per minute is 10,080 points, more than the chart is wide, so it uses 10-minute buckets.
const RANGES = {
  '1h': { label: '1 hour', ms: HOUR_MS, bucketMs: MINUTE_MS, tickMs: 10 * MINUTE_MS },
  '6h': { label: '6 hours', ms: 6 * HOUR_MS, bucketMs: MINUTE_MS, tickMs: HOUR_MS },
  '24h': { label: '24 hours', ms: DAY_MS, bucketMs: MINUTE_MS, tickMs: 4 * HOUR_MS },
  '7d': { label: '7 days', ms: 7 * DAY_MS, bucketMs: 10 * MINUTE_MS, tickMs: DAY_MS }
};
const DEFAULT_RANGE = '24h';

const readRange = (value) => (Object.hasOwn(RANGES, value) ? value : DEFAULT_RANGE);

// Decimal units, as network traffic is usually billed.
const UNITS = ['B', 'kB', 'MB', 'GB', 'TB', 'PB'];

const formatBytes = (bytes) => {
  let value = bytes;
  let unit = 0;
  while (Math.abs(value) >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${Number(value.toFixed(digits))} ${UNITS[unit]}`;
};

// The window of the range that ends with the current bucket.
const usageWindow = ({ now, range }) => {
  const { ms, bucketMs } = RANGES[range];
  const to = Math.floor(now / bucketMs) * bucketMs + bucketMs;
  return { from: to - ms, to };
};

// Every bucket of the window, oldest first, with zero for one with no traffic.
const fillBuckets = ({ rows, from, to, range }) => {
  const { bucketMs } = RANGES[range];
  const byTime = new Map(rows.map((row) => [row.timestamp, row]));
  const buckets = [];
  for (let t = from; t < to; t += bucketMs) {
    const row = byTime.get(t);
    buckets.push({ timestamp: t, rxBytes: row?.rxBytes ?? 0, txBytes: row?.txBytes ?? 0 });
  }
  return buckets;
};

// A step of 1, 2, 2.5, or 5 times a power of ten, so the ticks read well.
const niceStep = (roughStep) => {
  const power = 10 ** Math.floor(Math.log10(roughStep));
  const fraction = roughStep / power;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 2.5 ? 2.5 : fraction <= 5 ? 5 : 10;
  return nice * power;
};

const WIDTH = 960;
const HEIGHT = 300;
const MARGIN = { top: 12, right: 88, bottom: 28, left: 72 };
const TICKS = 4;
// Apart enough that the two end labels never overlap.
const LABEL_GAP = 16;

const round = (n) => Math.round(n * 10) / 10;

/** One line each for received and sent bytes, on a shared y axis from zero. */
const layoutChart = ({ buckets, from, to, range }) => {
  const { bucketMs, tickMs } = RANGES[range];
  const plotWidth = WIDTH - MARGIN.left - MARGIN.right;
  const plotHeight = HEIGHT - MARGIN.top - MARGIN.bottom;
  const peak = Math.max(0, ...buckets.map((b) => Math.max(b.rxBytes, b.txBytes)));
  const step = peak > 0 ? niceStep(peak / TICKS) : 250;
  const yMax = step * Math.max(1, Math.ceil(peak / step));
  // A bucket sits at its middle, so the last one is not on the edge.
  const x = (t) => round(MARGIN.left + ((t + bucketMs / 2 - from) / (to - from)) * plotWidth);
  const y = (bytes) => round(MARGIN.top + plotHeight - (bytes / yMax) * plotHeight);
  const path = (key) => buckets.map((b, i) => `${i === 0 ? 'M' : 'L'}${x(b.timestamp)} ${y(b[key])}`).join('');

  const yTicks = [];
  for (let value = 0; value <= yMax + step / 2; value += step) {
    yTicks.push({ y: y(value), label: formatBytes(value) });
  }
  const xTicks = [];
  for (let t = Math.ceil(from / tickMs) * tickMs; t <= to; t += tickMs) {
    const pos = round(MARGIN.left + ((t - from) / (to - from)) * plotWidth);
    xTicks.push({
      x: pos,
      timestamp: t,
      label: new Date(t).toISOString().slice(range === '7d' ? 5 : 11, range === '7d' ? 10 : 16)
    });
  }

  // Each label at the end of its line, pushed apart, and kept in the plot.
  const last = buckets[buckets.length - 1] ?? { rxBytes: 0, txBytes: 0 };
  const rxOnTop = last.rxBytes >= last.txBytes;
  let upper = y(Math.max(last.rxBytes, last.txBytes));
  let lower = y(Math.min(last.rxBytes, last.txBytes));
  if (lower - upper < LABEL_GAP) {
    const middle = (upper + lower) / 2;
    upper = middle - LABEL_GAP / 2;
    lower = middle + LABEL_GAP / 2;
  }
  const bottom = MARGIN.top + plotHeight;
  const shift = Math.max(0, lower - bottom) - Math.max(0, MARGIN.top - upper);
  upper = round(upper - shift);
  lower = round(lower - shift);

  return {
    width: WIDTH,
    height: HEIGHT,
    plot: { left: MARGIN.left, top: MARGIN.top, right: MARGIN.left + plotWidth, bottom },
    rxPath: path('rxBytes'),
    txPath: path('txBytes'),
    yTicks,
    xTicks,
    labelX: MARGIN.left + plotWidth + 8,
    rxLabelY: rxOnTop ? upper : lower,
    txLabelY: rxOnTop ? lower : upper
  };
};

export { RANGES, DEFAULT_RANGE, readRange, formatBytes, usageWindow, fillBuckets, niceStep, layoutChart };
