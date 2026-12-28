import { consola } from 'consola/basic';
import { listNetworkUsageOverTime, sumNetworkUsage } from '../../models/network-usage.js';
import { DEFAULT_RANGE, RANGES, fillBuckets, formatBytes, layoutChart, readRange, usageWindow } from './chart.js';

const logFailure = (what, error) =>
  consola.error(`USAGE could not ${what}`, { 'event.domain': 'usage', 'error.type': String(error) });

// The busiest bucket by both directions, or null for a window with no traffic.
const findPeak = (buckets) => {
  let peak = null;
  for (const bucket of buckets) {
    const total = bucket.rxBytes + bucket.txBytes;
    if (total > 0 && (!peak || total > peak.total)) peak = { ...bucket, total };
  }
  return peak;
};

/** Data for views/usage/report.eta.html. Covers the whole workspace without `browserInstanceId`. */
const loadUsageReport = async (c, { path, browserInstanceId = null }) => {
  const workspaceId = c.get('workspace').id;
  const range = readRange(c.req.query('range'));
  const { bucketMs, bucketLabel } = RANGES[range];
  const { from, to } = usageWindow({ now: Date.now(), range });
  const overTime = await listNetworkUsageOverTime({ workspaceId, from, to, bucketMs, browserInstanceId });
  if (overTime.error) logFailure('list the usage over time', overTime.error);
  const buckets = fillBuckets({ rows: overTime.data ?? [], from, to, range });
  const rxTotal = buckets.reduce((sum, b) => sum + b.rxBytes, 0);
  const txTotal = buckets.reduce((sum, b) => sum + b.txBytes, 0);
  const peak = findPeak(buckets);
  const hrefFor = (key) => `${path}?range=${key}`;

  return {
    from,
    to,
    failed: Boolean(overTime.error),
    range,
    ranges: Object.entries(RANGES).map(([key, { label }]) => ({
      key,
      label,
      href: hrefFor(key),
      current: key === range
    })),
    selfHref: hrefFor(range),
    bucketLabel,
    // Do not replay the animation on each htmx refresh.
    animate: c.req.header('HX-Request') !== 'true',
    rxTotal: formatBytes(rxTotal),
    txTotal: formatBytes(txTotal),
    peak: peak && { total: formatBytes(peak.total), at: new Date(peak.timestamp).toISOString() },
    hasTraffic: rxTotal + txTotal > 0,
    chart: layoutChart({ buckets, from, to, range }),
    // For the hover readout and the table view.
    points: buckets.map((b) => [b.timestamp, b.rxBytes, b.txBytes]),
    rows: buckets
      .filter((b) => b.rxBytes + b.txBytes > 0)
      .reverse()
      .map((b) => ({
        at: new Date(b.timestamp).toISOString(),
        rx: formatBytes(b.rxBytes),
        tx: formatBytes(b.txBytes)
      }))
  };
};

const barLength = (bytes, other) => (bytes > 0 ? Math.max(1, Math.round((100 * bytes) / Math.max(bytes, other))) : 0);

/** Null on failure. Uses the default range of the full report, so the numbers match. */
const loadUsageSummary = async ({ workspaceId, browserInstanceId = null }) => {
  const usage = await sumNetworkUsage({
    workspaceId,
    browserInstanceId,
    ...usageWindow({ now: Date.now(), range: DEFAULT_RANGE })
  });
  if (usage.error) {
    logFailure('sum the usage', usage.error);
    return null;
  }
  const { rxBytes, txBytes } = usage.data;
  return {
    label: RANGES[DEFAULT_RANGE].label,
    rx: formatBytes(rxBytes),
    tx: formatBytes(txBytes),
    // Percent of the bigger one, so they compare at a glance.
    rxBar: barLength(rxBytes, txBytes),
    txBar: barLength(txBytes, rxBytes)
  };
};

export { loadUsageReport, loadUsageSummary, logFailure };
