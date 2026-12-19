import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { Eta } from 'eta';

const ROOT = join(import.meta.dirname, '..', '..');
const ORIGIN = 'http://grid.test';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAJCAIAAAC0SDtlAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQY02OIIhEwjGoYFBoA2ceX4T9CusMAAAAASUVORK5CYII=',
  'base64'
);

const browsers = Array.from({ length: 120 }, (_, i) => ({
  publicId: `b${String(i).padStart(4, '0')}`,
  browserName: `browser-${i}`,
  status: i < 2 ? 'running' : 'suspended',
  hasThumbnail: true
}));

const renderGrid = () =>
  new Eta({ views: join(ROOT, 'views'), defaultExtension: '.eta.html' }).render('browsers/grid', {
    email: 'user@example.com',
    csrfToken: 'token',
    workspace: { name: 'Personal', isPersonal: true },
    workspaces: [],
    breadcrumbs: [],
    statusFilter: 'active',
    statusFilters: [],
    statusQuery: '',
    filterField: { pills: [], tags: [], status: 'active', statuses: [], pattern: '', hint: '' },
    filtersActive: false,
    pageQuery: '',
    view: 'grid',
    browsers,
    scriptNonce: '',
    screenshotCacheBust: Date.now()
  });

const openGrid = async (page, { failOnce = () => false, hang = () => false } = {}) => {
  const stats = { requested: new Map(), inFlight: 0, maxInFlight: 0, polls: 0 };
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/browsers/grid') {
      if (route.request().headers()['hx-request']) stats.polls++;
      return route.fulfill({ contentType: 'text/html', body: renderGrid() });
    }
    if (/^\/browsers\/[^/]+\/view$/.test(url.pathname)) {
      if (url.searchParams.has('t')) return route.fulfill({ contentType: 'image/png', body: PNG });
      const count = (stats.requested.get(url.pathname) || 0) + 1;
      stats.requested.set(url.pathname, count);
      if (hang(url.pathname)) return;
      stats.inFlight++;
      stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight);
      await new Promise((resolve) => setTimeout(resolve, 50));
      stats.inFlight--;
      if (count === 1 && failOnce(url.pathname)) return route.fulfill({ status: 500 });
      return route.fulfill({ contentType: 'image/png', body: PNG });
    }
    const file = join(ROOT, 'public', url.pathname);
    try {
      return route.fulfill({ body: readFileSync(file), contentType: file.endsWith('.css') ? 'text/css' : undefined });
    } catch {
      return route.fulfill({ status: 404 });
    }
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`${ORIGIN}/browsers/grid`, { waitUntil: 'domcontentloaded' });
  return stats;
};

const visibleSuspendedLoaded = (page, skip = '') =>
  page.evaluate(
    (skip) =>
      [...document.querySelectorAll('.browser-suspended-preview img')]
        .filter((img) => img.getBoundingClientRect().top < innerHeight && img.id !== skip)
        .every((img) => img.naturalWidth > 0),
    skip
  );

test('the grid loads suspended thumbnails at most 3 at a time, and only once', async ({ page }) => {
  const stats = await openGrid(page);

  await expect.poll(() => visibleSuspendedLoaded(page), { timeout: 15000 }).toBe(true);
  await expect.poll(() => stats.polls, { timeout: 10000 }).toBeGreaterThanOrEqual(2);

  expect(stats.maxInFlight).toBeLessThanOrEqual(3);
  expect(stats.requested.size).toBeGreaterThan(0);
  expect(stats.requested.size).toBeLessThan(browsers.length - 2);
  expect([...stats.requested.values()].every((count) => count === 1)).toBe(true);
});

test('the grid loads a failed suspended thumbnail again, still at most 3 at a time', async ({ page }) => {
  const stats = await openGrid(page, { failOnce: (path) => Number(path.slice(-9, -5)) % 2 === 0 });

  await expect.poll(() => stats.polls, { timeout: 10000 }).toBeGreaterThanOrEqual(2);
  await expect.poll(() => visibleSuspendedLoaded(page), { timeout: 15000 }).toBe(true);

  expect(stats.maxInFlight).toBeLessThanOrEqual(3);
  expect([...stats.requested.values()].some((count) => count === 2)).toBe(true);
});

test('a suspended thumbnail that never answers does not stop the others', async ({ page }) => {
  test.setTimeout(60000);
  const stats = await openGrid(page, { hang: (path) => path === '/browsers/b0002/view' });

  await expect.poll(() => visibleSuspendedLoaded(page, 'screenshot-b0002'), { timeout: 30000 }).toBe(true);
  expect(stats.requested.get('/browsers/b0002/view')).toBe(1);
  expect(stats.maxInFlight).toBeLessThanOrEqual(3);
});
