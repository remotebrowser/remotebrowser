import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../../render.js';
import { createCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import { requireWorkspaceRole, buildBreadcrumbs, loadWorkspaceSwitcherItems } from '../../middleware/workspace.js';
import { getBrowserInstanceByPublicId } from '../../models/browsers.js';
import { listNetworkUsageByBrowser, listNetworkUsageOverTime } from '../../models/network-usage.js';
import { RANGES, fillBuckets, formatBytes, layoutChart, readRange, usageWindow } from './chart.js';

export const routes = new Hono();

const logFailure = (what, error) =>
  consola.error(`USAGE could not list ${what}`, { 'event.domain': 'usage', 'error.type': String(error) });

const rangeQuery = (range, publicId) => {
  const params = new URLSearchParams({ range });
  if (publicId) params.set('browser', publicId);
  return `/usage?${params}`;
};

// The busiest bucket by both directions, or null for a window with no traffic.
const findPeak = (buckets) => {
  let peak = null;
  for (const bucket of buckets) {
    const total = bucket.rxBytes + bucket.txBytes;
    if (total > 0 && (!peak || total > peak.total)) peak = { ...bucket, total };
  }
  return peak;
};

routes.get('/', requireUser, requireWorkspaceRole('User'), async (c) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const range = readRange(c.req.query('range'));
  const { bucketMs } = RANGES[range];
  const now = Date.now();

  // An unknown browser shows the whole workspace, rather than an empty chart.
  const publicId = c.req.query('browser');
  const browser = publicId ? (await getBrowserInstanceByPublicId({ workspaceId: workspace.id, publicId })).data : null;

  const { from, to } = usageWindow({ now, range });
  const overTime = await listNetworkUsageOverTime({
    workspaceId: workspace.id,
    from,
    to,
    bucketMs,
    browserInstanceId: browser?.browserInstanceId ?? null
  });
  if (overTime.error) logFailure('the usage over time', overTime.error);
  const buckets = fillBuckets({ rows: overTime.data ?? [], from, to, range });

  const byBrowser = await listNetworkUsageByBrowser({ workspaceId: workspace.id, from, to });
  if (byBrowser.error) logFailure('the usage by browser', byBrowser.error);

  const rxTotal = buckets.reduce((sum, b) => sum + b.rxBytes, 0);
  const txTotal = buckets.reduce((sum, b) => sum + b.txBytes, 0);
  const peak = findPeak(buckets);

  return c.html(
    eta.render('usage/index', {
      email: user.email,
      csrfToken: createCsrfToken(c),
      workspace,
      workspaces: await loadWorkspaceSwitcherItems(c),
      breadcrumbs: buildBreadcrumbs('Network usage'),
      failed: Boolean(overTime.error || byBrowser.error),
      range,
      ranges: Object.entries(RANGES).map(([key, { label }]) => ({
        key,
        label,
        href: rangeQuery(key, browser?.publicId),
        current: key === range
      })),
      perBucket: bucketMs === 60 * 1000 ? 'per minute' : `per ${bucketMs / (60 * 1000)} minutes`,
      browser: browser && { publicId: browser.publicId, browserName: browser.browserName },
      selfHref: rangeQuery(range, browser?.publicId),
      allBrowsersHref: rangeQuery(range, null),
      rxTotal: formatBytes(rxTotal),
      txTotal: formatBytes(txTotal),
      peak: peak && {
        total: formatBytes(peak.total),
        at: new Date(peak.timestamp).toISOString()
      },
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
        })),
      browsers: (byBrowser.data ?? []).map((row) => ({
        publicId: row.publicId,
        browserName: row.browserName,
        status: row.status,
        href: row.publicId ? rangeQuery(range, row.publicId) : null,
        rx: formatBytes(row.rxBytes),
        tx: formatBytes(row.txBytes),
        total: formatBytes(row.rxBytes + row.txBytes),
        selected: Boolean(browser && row.publicId === browser.publicId)
      }))
    })
  );
});
