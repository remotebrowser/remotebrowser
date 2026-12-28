// Computed on the server so the chart needs no script; public/usage-chart.js only adds the hover readout.

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// Keep it under 100 bars, so each is wide enough to see and hover.
const RANGES = {
  '1h': { label: '1 hour', ms: HOUR_MS, bucketMs: MINUTE_MS, bucketLabel: 'minute', tickMs: 10 * MINUTE_MS },
  '6h': { label: '6 hours', ms: 6 * HOUR_MS, bucketMs: 5 * MINUTE_MS, bucketLabel: '5 minutes', tickMs: HOUR_MS },
  '24h': { label: '24 hours', ms: DAY_MS, bucketMs: 15 * MINUTE_MS, bucketLabel: '15 minutes', tickMs: 4 * HOUR_MS },
  '7d': { label: '7 days', ms: 7 * DAY_MS, bucketMs: 2 * HOUR_MS, bucketLabel: '2 hours', tickMs: DAY_MS }
};
const DEFAULT_RANGE = '24h';

const readRange = (value) => (Object.hasOwn(RANGES, value) ? value : DEFAULT_RANGE);

// Decimal units, as network traffic is usually billed.
const UNITS = ['kB', 'MB', 'GB', 'TB', 'PB'];

// Round up, so a little traffic does not show as zero.
const formatBytes = (bytes) => {
  let value = Math.ceil(bytes / 1000);
  let unit = 0;
  while (Math.abs(value) >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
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
const MARGIN = { top: 12, right: 24, bottom: 28, left: 72 };
const TICKS = 4;
// Between bars, and between the sent and received parts.
const GAP = 2;
const RADIUS = 3;

const round = (n) => Math.round(n * 10) / 10;

// Only the top part of a bar has round corners.
const barPath = ({ x, width, top, bottom, rounded }) => {
  const height = bottom - top;
  if (height <= 0) return '';
  const r = rounded ? Math.min(RADIUS, width / 2, height) : 0;
  const [left, right, up, down] = [x, x + width, top, bottom].map(round);
  if (r === 0) return `M${left} ${down}V${up}H${right}V${down}Z`;
  return `M${left} ${down}V${round(top + r)}Q${left} ${up} ${round(x + r)} ${up}H${round(x + width - r)}Q${right} ${up} ${right} ${round(top + r)}V${down}Z`;
};

/** One bar per bucket, with sent bytes stacked on received bytes. */
const layoutChart = ({ buckets, from, to, range }) => {
  const { tickMs } = RANGES[range];
  const plotWidth = WIDTH - MARGIN.left - MARGIN.right;
  const plotHeight = HEIGHT - MARGIN.top - MARGIN.bottom;
  const peak = Math.max(0, ...buckets.map((b) => b.rxBytes + b.txBytes));
  // Labels are in whole kB, so avoid a 2.5 kB step.
  const nice = niceStep(Math.max(1000, peak / TICKS));
  const step = nice === 2500 ? 5000 : nice;
  const yMax = step * Math.max(1, Math.ceil(peak / step));
  const bottom = MARGIN.top + plotHeight;
  const heightOf = (bytes) => (bytes / yMax) * plotHeight;
  const y = (bytes) => round(bottom - heightOf(bytes));

  const slot = plotWidth / buckets.length;
  const width = slot - GAP;
  let rxPath = '';
  let txPath = '';
  buckets.forEach(({ rxBytes, txBytes }, i) => {
    if (rxBytes + txBytes === 0) return;
    const x = MARGIN.left + i * slot + GAP / 2;
    // Keep a little traffic visible.
    const height = Math.max(1, heightOf(rxBytes + txBytes));
    const top = bottom - height;
    const middle = bottom - height * (rxBytes / (rxBytes + txBytes));
    // Skip the gap if it would hide a short sent part.
    const gap = middle < bottom && middle - top > 2 * GAP ? GAP : 0;
    rxPath += barPath({ x, width, top: middle, bottom, rounded: txBytes === 0 });
    txPath += barPath({ x, width, top, bottom: middle - gap, rounded: true });
  });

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

  return {
    width: WIDTH,
    height: HEIGHT,
    plot: { left: MARGIN.left, top: MARGIN.top, right: MARGIN.left + plotWidth, bottom },
    rxPath,
    txPath,
    yTicks,
    xTicks
  };
};

export { RANGES, DEFAULT_RANGE, readRange, formatBytes, usageWindow, fillBuckets, niceStep, layoutChart };
