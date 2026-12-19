import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from '@playwright/test';
import { Eta } from 'eta';
import {
  STATUS_FILTERS,
  filterField,
  readBrowserFilters,
  setHistoryHeader,
  statusFilterQuery
} from '../../src/routes/browsers/status-filter.js';

const ROOT = join(import.meta.dirname, '..', '..');
const ORIGIN = 'http://filters.test';
const eta = new Eta({ views: join(ROOT, 'views'), defaultExtension: '.eta.html' });

const browsers = Array.from({ length: 6 }, (_, i) => ({
  publicId: `b${i}`,
  browserName: `browser-with-a-long-name-${i}`,
  status: i % 2 ? 'suspended' : 'running',
  tags: ['env:qa', 'team:payments', 'region:eu'],
  hasThumbnail: false
}));

const longTags = ['w'.repeat(32), 'm'.repeat(32), 'team:'.padEnd(32, 'c')];

const renderPage = (url, request) => {
  const path = url.pathname;
  const queries = {};
  for (const key of new Set(url.searchParams.keys())) queries[key] = url.searchParams.getAll(key);
  const read = readBrowserFilters(queries);
  if (read.error) return { status: 400, html: read.error.message, headers: {}, text: true };
  const { status, filters } = read;
  const address = `${path}${statusFilterQuery(status, filters)}`;
  const headers = {};
  setHistoryHeader({ req: { header: () => request['hx-trigger'] }, header: (k, v) => (headers[k] = v) }, address);
  const html = eta.render(path === '/browsers' ? 'browsers/index' : 'browsers/grid', {
    email: 'demo@example.com',
    csrfToken: 'token',
    workspace: { id: 7, name: 'Personal', isPersonal: true },
    workspaces: [],
    breadcrumbs: [],
    statusFilter: status,
    statusFilters: STATUS_FILTERS,
    statusQuery: statusFilterQuery(status),
    filterField: filterField(path, status, filters),
    filtersActive: Object.keys(filters).length > 0,
    pageQuery: statusFilterQuery(status, filters),
    listQuery: statusFilterQuery(status, filters),
    gridFilterQuery: statusFilterQuery(status, filters),
    view: path === '/browsers' ? 'list' : 'grid',
    browsers: url.searchParams.has('long') ? browsers.map((b) => ({ ...b, tags: longTags })) : browsers,
    scriptNonce: '',
    screenshotCacheBust: 1
  });
  return { status: 200, html, headers };
};

const SUGGESTION_TAGS = ['env:qa', 'env:prod', 'region:eu', 'team:payments', longTags[0]];

const gates = new WeakMap();
const asked = new WeakMap();

const hold = (page, match, mode) => {
  const gate = { mode };
  gate.arrived = new Promise((resolve) => (gate.arrive = resolve));
  gate.released = new Promise((resolve) => (gate.release = resolve));
  gate.match = match;
  gates.get(page).push(gate);
  return gate;
};

const open = async (page, width, path) => {
  const requests = [];
  gates.set(page, []);
  asked.set(page, []);
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    const request = route.request().headers();
    if (url.pathname === '/browsers/filter-suggestions') {
      asked.get(page).push(url.searchParams.get('q'));
      const gate = gates.get(page).find((g) => !g.taken && g.match(url, request));
      if (gate) {
        gate.taken = true;
        gate.arrive();
        await gate.released;
      }
      const q = url.searchParams.get('q');
      if (gate?.mode === '500') return route.fulfill({ status: 500, body: 'Oops' });
      if (url.searchParams.get('w') !== '7') return route.fulfill({ json: [] });
      return route.fulfill({ json: SUGGESTION_TAGS.filter((tag) => tag.startsWith(q)) });
    }
    if (url.pathname === '/browsers' || url.pathname === '/browsers/grid') {
      if (request['hx-trigger'] === 'browser-filters') requests.push(`${url.pathname}${url.search}`);
      const { status, html, headers, text } = renderPage(url, request);
      const gate = gates.get(page).find((g) => !g.taken && g.match(url, request));
      if (gate) {
        gate.taken = true;
        gate.arrive();
        await gate.released;
        if (gate.mode === 'abort') return route.abort('failed');
        if (gate.mode === '500') return route.fulfill({ status: 500, contentType: 'text/html', body: '<h1>Oops</h1>' });
        if (gate.mode === '204') return route.fulfill({ status: 204 });
      }
      return route.fulfill({ status, contentType: text ? 'text/plain' : 'text/html', body: html, headers });
    }
    try {
      const file = join(ROOT, 'public', url.pathname);
      return route.fulfill({ body: readFileSync(file), contentType: file.endsWith('.css') ? 'text/css' : undefined });
    } catch {
      return route.fulfill({ status: 404 });
    }
  });
  await page.setViewportSize({ width, height: 800 });
  await page.goto(`${ORIGIN}${path}`);
  return requests;
};

const isFilter = (url, request) => request['hx-trigger'] === 'browser-filters';

const settled = (page) =>
  page.waitForFunction(() => !document.querySelector('.htmx-request, .htmx-settling, .htmx-swapping'));

const WIDTHS = [390, 481, 570, 768, 1200];

const FILTERED = 'status=running&tag=env%3Aqa&tag=team%3Apayments';

for (const width of WIDTHS) {
  for (const path of ['/browsers/grid', '/browsers']) {
    test(`the filter row fits ${width}px wide on ${path} without overlap`, async ({ page }) => {
      await open(page, width, `${path}?${FILTERED}`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await expect(page.locator('.pillbox')).toBeVisible();
      await expect(page.locator('.filter-pill')).toHaveCount(3);
      await expect(page.locator('#filter-entry')).toBeVisible();
      await expect(page.locator('#browser-view-toggle')).toBeVisible();
      const overlap = await page.evaluate(() => {
        const [a, b] = ['.pillbox', '#browser-view-toggle'].map((selector) =>
          document.querySelector(selector).getBoundingClientRect()
        );
        return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      });
      expect(overlap).toBe(false);
    });
  }
}

for (const width of [390, 768, 1200]) {
  for (const path of ['/browsers/grid', '/browsers']) {
    test(`three 32 character tags do not scroll ${width}px wide ${path}`, async ({ page }) => {
      const long = longTags.map((tag) => `tag=${tag}`).join('&');
      await open(page, width, `${path}?long=1&${long}`);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const chips = page.locator('#browser-view .browser-tags').first();
      await expect(chips).toBeVisible();
      expect(await chips.evaluate((e) => e.getBoundingClientRect().right <= innerWidth)).toBe(true);
      const box = await page.locator('.pillbox').boundingBox();
      for (const pill of await page.locator('.filter-pill').all()) {
        const { x, width: w } = await pill.boundingBox();
        expect(x + w).toBeLessThanOrEqual(box.x + box.width);
      }
    });
  }
}

test('a phone card shows one tag chip and the count of the others', async ({ page }) => {
  await open(page, 390, '/browsers/grid');
  const card = page.locator('.browser-grid-card').first();
  await expect(card.locator('.browser-tag:visible')).toHaveCount(1);
  await expect(card.locator('.browser-tags-more:visible')).toHaveText('+2');
  await expect(card.locator('.browser-tags')).toHaveAttribute('title', 'env:qa, team:payments, region:eu');
});

test('a desktop card shows two tag chips and the count of the others', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const card = page.locator('.browser-grid-card').first();
  await expect(card.locator('.browser-tag:visible')).toHaveCount(2);
  await expect(card.locator('.browser-tags-more:visible')).toHaveText('+1');
});

const pills = (page) => page.locator('.filter-pill-text');

test('an old address with a status and a tag shows both as pills', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?status=running&tag=qa');
  await expect(pills(page)).toHaveText(['status:running', 'qa']);
  await expect(page.locator('#filter-entry')).toHaveValue('');
});

test('the default Active view has no pill, and a terminated status is a pill', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await expect(page.locator('.filter-pill')).toHaveCount(0);
  await expect(page.locator('#filter-entry')).toHaveAttribute('placeholder', 'Add a tag or status:running');
  await open(page, 1200, '/browsers/grid?status=terminated');
  await expect(pills(page)).toHaveText(['status:terminated']);
});

test('Enter adds a pill, keeps the focus in the box, and pushes the address', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid');
  const length = await page.evaluate(() => history.length);
  await page.locator('#filter-entry').fill('ENV:QA');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['env:qa']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?tag=env%3Aqa`);
  await expect(page.locator('#filter-entry')).toBeFocused();
  await expect(page.locator('#filter-entry')).toHaveValue('');
  expect(await page.evaluate(() => history.length)).toBe(length + 1);
  expect(requests).toEqual(['/browsers/grid?filter=ENV%3AQA']);
});

test('a comma adds a pill, and the next entries add to it', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid');
  await page.locator('#filter-entry').pressSequentially('env:qa,');
  await expect(pills(page)).toHaveText(['env:qa']);
  await expect(page.locator('#filter-entry')).toHaveValue('');
  await settled(page);
  await page.locator('#filter-entry').pressSequentially('team:payments,');
  await expect(pills(page)).toHaveText(['env:qa', 'team:payments']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?tag=env%3Aqa&tag=team%3Apayments`);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toBe('/browsers/grid?tag=env%3Aqa&filter=team%3Apayments');
});

test('a new status entry replaces the old status pill', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?status=running&tag=qa');
  await page.locator('#filter-entry').fill('status:terminated');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['status:terminated', 'qa']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?status=terminated&tag=qa`);
  await settled(page);
  await page.locator('#filter-entry').fill('status:active');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['qa']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?tag=qa`);
});

test('Backspace in an empty box removes the last pill, and not in a box with text', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?status=running&tag=a&tag=b');
  await page.locator('#filter-entry').focus();
  await page.locator('#filter-entry').pressSequentially('xy');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Backspace');
  await expect(pills(page)).toHaveText(['status:running', 'a', 'b']);
  await page.keyboard.press('Backspace');
  await expect(pills(page)).toHaveText(['status:running', 'a']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?status=running&tag=a`);
  await expect(page.locator('#filter-entry')).toBeFocused();
  await settled(page);
  await page.keyboard.press('Backspace');
  await expect(pills(page)).toHaveText(['status:running']);
  await expect(page.locator('#filter-entry')).toBeFocused();
  await settled(page);
  await page.keyboard.press('Backspace');
  await expect(page.locator('.filter-pill')).toHaveCount(0);
});

test('a pill is removed from the keyboard, and the focus moves to the box', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?status=running&tag=a');
  const remove = page.getByRole('link', { name: 'Remove a' });
  await remove.focus();
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['status:running']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?status=running`);
  await expect(page.locator('#filter-entry')).toBeFocused();
});

test('Tab goes from the pills to the box, then to the view buttons', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?status=running&tag=a');
  await page.getByRole('link', { name: 'Remove status:running' }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Remove a' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#filter-entry')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#browser-view-toggle button').first()).toBeFocused();
});

test('an unknown status or a bad tag shows the message and sends no request', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid?tag=qa');
  for (const text of ['status:bogus', '-a', 'a;b']) {
    await page.locator('#filter-entry').fill(text);
    await page.keyboard.press('Enter');
    expect(await page.locator('#filter-entry').evaluate((input) => input.validity.patternMismatch)).toBe(true);
    await expect(page.locator('#filter-entry')).toHaveAttribute(
      'title',
      /^Use a tag of 1 to 32 ASCII letters.*status:/
    );
  }
  await page.locator('#filter-entry').fill('a, status:bogus');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  expect(requests).toEqual([]);
  await expect(pills(page)).toHaveText(['qa']);
});

test('Back and Forward restore the pills', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['a']);
  await settled(page);
  await page.locator('#filter-entry').fill('status:running');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['status:running', 'a']);
  await settled(page);
  const reload = async (navigate) => {
    await page.evaluate(() => (window.oldDocument = true));
    await navigate();
    await page.waitForFunction(() => !window.oldDocument);
    await page.waitForLoadState('load');
  };
  await reload(() => page.goBack());
  await expect(pills(page)).toHaveText(['a']);
  await reload(() => page.goBack());
  await expect(page.locator('.filter-pill')).toHaveCount(0);
  await reload(() => page.goForward());
  await expect(pills(page)).toHaveText(['a']);
});

test('text typed in the box stays through a poll of the list', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?tag=qa');
  await page.locator('#filter-entry').fill('typing');
  await page.waitForTimeout(3500);
  await expect(page.locator('#filter-entry')).toHaveValue('typing');
  await expect(page.locator('#filter-entry')).toBeFocused();
});

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('Enter in the box submits the typed entries and keeps the pills', async ({ page }) => {
    await open(page, 1200, '/browsers/grid?status=suspended&tag=qa');
    await page.locator('#filter-entry').fill('status:running, Env:QA team:a');
    await page.locator('#filter-entry').press('Enter');
    await expect(page).toHaveURL(
      `${ORIGIN}/browsers/grid?status=suspended&tag=qa&filter=status%3Arunning%2C+Env%3AQA+team%3Aa`
    );
    await expect(pills(page)).toHaveText(['status:running', 'qa', 'env:qa', 'team:a']);
  });

  test('a pill link removes its entry', async ({ page }) => {
    await open(page, 1200, '/browsers/grid?status=running&tag=qa');
    await page.getByRole('link', { name: 'Remove qa' }).click();
    await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?status=running`);
    await expect(pills(page)).toHaveText(['status:running']);
  });
});

test('text typed while a request runs stays in the box and keeps the focus', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter);
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await page.locator('#filter-entry').pressSequentially('bc');
  gate.release();
  await expect(pills(page)).toHaveText(['a']);
  await expect(page.locator('#filter-entry')).toHaveValue('bc');
  await expect(page.locator('#filter-entry')).toBeFocused();
});

test('Enter and comma are ignored while a request runs, and the text stays in the box', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter);
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await page.locator('#filter-entry').fill('b');
  await page.keyboard.press('Enter');
  await page.keyboard.press(',');
  await expect(page.locator('#filter-entry')).toHaveValue('b');
  gate.release();
  await expect(pills(page)).toHaveText(['a']);
  await expect(page.locator('#filter-entry')).toHaveValue('b');
  expect(requests).toEqual(['/browsers/grid?filter=a']);
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['a', 'b']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?tag=a&tag=b`);
});

test('a second action while a request runs is dropped, and the address matches the first', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid?tag=a&tag=b&tag=c');
  const gate = hold(page, (url, request) => !request['hx-trigger'] && Boolean(request['hx-request']));
  await page.getByRole('link', { name: 'Remove a' }).click();
  await gate.arrived;
  await page.getByRole('link', { name: 'Remove b' }).click({ force: true });
  await page.getByRole('button', { name: 'List' }).click();
  gate.release();
  await expect(pills(page)).toHaveText(['b', 'c']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?tag=b&tag=c`);
  await page.waitForTimeout(300);
  await expect(pills(page)).toHaveText(['b', 'c']);
  expect(requests).toEqual([]);
});

test('removing a pill is dropped while a request runs', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?status=running&tag=qa');
  const gate = hold(page, isFilter);
  await page.locator('#filter-entry').fill('b');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await page.getByRole('link', { name: 'Remove qa' }).click();
  gate.release();
  await expect(pills(page)).toHaveText(['status:running', 'qa', 'b']);
  await page.waitForTimeout(300);
  await expect(pills(page)).toHaveText(['status:running', 'qa', 'b']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?status=running&tag=qa&tag=b`);
});

test('a poll that is running when a filter starts does not bring back the old results', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?tag=qa');
  const poll = hold(page, (url, request) => request['hx-trigger'] === 'browser-view');
  await poll.arrived;
  await page.locator('#filter-entry').fill('b');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['qa', 'b']);
  await expect(page.locator('#browser-view')).toHaveAttribute('hx-get', '/browsers/grid?tag=qa&tag=b');
  poll.release();
  await page.waitForTimeout(300);
  await expect(page.locator('#browser-view')).toHaveAttribute('hx-get', '/browsers/grid?tag=qa&tag=b');
});

test('a filter response that comes after a poll swap still updates the results and the next poll', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?tag=qa');
  const gate = hold(page, isFilter);
  await page.locator('#filter-entry').fill('b');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await page.evaluate(() =>
    htmx.ajax('GET', '/browsers/grid?tag=qa', {
      target: '#browser-results',
      select: '#browser-view',
      swap: 'innerHTML'
    })
  );
  await expect(page.locator('#browser-view')).toHaveAttribute('hx-get', '/browsers/grid?tag=qa');
  gate.release();
  await expect(page.locator('#browser-view')).toHaveAttribute('hx-get', '/browsers/grid?tag=qa&tag=b');
});

test('Back after a commit restores the old pills, and a later commit does not bring old filters back', async ({
  page
}) => {
  const requests = await open(page, 1200, '/browsers/grid?tag=a');
  await page.locator('#filter-entry').fill('b');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['a', 'b']);
  await page.evaluate(() => (window.sameDocument = true));
  await page.goBack();
  await expect(pills(page)).toHaveText(['a']);
  expect(await page.evaluate(() => window.sameDocument)).toBeUndefined();
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?tag=a`);
  await page.locator('#filter-entry').fill('c');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['a', 'c']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?tag=a&tag=c`);
  expect(requests).toEqual(['/browsers/grid?tag=a&filter=b', '/browsers/grid?tag=a&filter=c']);
});

test('a change of the #fragment does not cancel a running commit', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter);
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await page.evaluate(() => (location.hash = 'part'));
  gate.release();
  await expect(pills(page)).toHaveText(['a']);
});

test('a popstate for a #fragment does not stop the poll or the view buttons', async ({ page }) => {
  const polls = [];
  await open(page, 1200, '/browsers/grid?tag=a');
  page.on('request', (request) => request.headers()['hx-trigger'] === 'browser-view' && polls.push(request.url()));
  await page.evaluate(() => {
    location.hash = 'x';
    location.hash = 'y';
    history.back();
  });
  await page.waitForTimeout(3500);
  expect(polls.length).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'List' }).click();
  await expect(page).toHaveURL(`${ORIGIN}/browsers?tag=a`);
  await expect(page.locator('#browser-view-toggle button[aria-pressed="true"]')).toHaveText('List');
});

test('the eleventh tag shows the server message in the box and in the status line', async ({ page }) => {
  await open(page, 1200, `/browsers/grid?${Array.from({ length: 10 }, (_, i) => `tag=t${i}`).join('&')}`);
  await page.locator('#filter-entry').fill('eleventh');
  await page.keyboard.press('Enter');
  await expect(page.locator('#filter-entry')).toHaveValue('eleventh');
  await expect
    .poll(() => page.locator('#filter-entry').evaluate((input) => input.validationMessage))
    .toBe('Use up to 10 tags.');
  await expect(page.locator('#filter-status')).toHaveText('Use up to 10 tags.');
  await page.locator('#filter-entry').pressSequentially('x');
  expect(await page.locator('#filter-entry').evaluate((input) => input.validationMessage)).toBe('');
});

test('a paste of seven 32 character tags is not cut', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const tags = 'abcdefg'.split('').map((letter) => letter.repeat(32));
  await page.locator('#filter-entry').fill(tags.join(' '));
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(tags);
});

test('Enter, comma, and Backspace are ignored while an IME composes', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid?tag=a');
  await page.locator('#filter-entry').fill('b');
  const prevented = await page
    .locator('#filter-entry')
    .evaluate((input) =>
      ['Enter', ','].map(
        (key) =>
          !input.dispatchEvent(
            new KeyboardEvent('keydown', { key, isComposing: true, bubbles: true, cancelable: true })
          )
      )
    );
  expect(prevented).toEqual([false, false]);
  await page.locator('#filter-entry').fill('');
  await page
    .locator('#filter-entry')
    .evaluate((input) =>
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', isComposing: true, bubbles: true }))
    );
  await page.waitForTimeout(300);
  expect(requests).toEqual([]);
  await expect(pills(page)).toHaveText(['a']);
});

test('leaving the box does not send the text, and the text stays', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid');
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Tab');
  await page.waitForTimeout(300);
  expect(requests).toEqual([]);
  await expect(page.locator('#filter-entry')).toHaveValue('a');
});

test('the remove button is at least 24 by 24 pixels and the pill stays as tall as before', async ({ page }) => {
  await open(page, 390, '/browsers/grid?tag=a');
  const box = await page.getByRole('link', { name: 'Remove a' }).boundingBox();
  expect(box.width).toBeGreaterThanOrEqual(24);
  expect(box.height).toBeGreaterThanOrEqual(24);
  expect((await page.locator('.filter-pill').boundingBox()).height).toBeLessThan(24);
});

test('an old address with a tag that starts with status: shows it as a tag and removes it', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?tag=status%3Aqa&status=running');
  await expect(pills(page)).toHaveText(['status:running', 'status:qa']);
  await page.getByRole('link', { name: 'Remove status:qa' }).click();
  await expect(pills(page)).toHaveText(['status:running']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?status=running`);
});

test('Back and Forward load the page again from the address', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['a']);
  await settled(page);
  await page.evaluate(() => (window.sameDocument = true));
  await page.goBack();
  await page.waitForLoadState('load');
  await expect(page.locator('.filter-pill')).toHaveCount(0);
  expect(await page.evaluate(() => window.sameDocument)).toBeUndefined();
  await page.evaluate(() => (window.sameDocument = true));
  await page.goForward();
  await page.waitForLoadState('load');
  await expect(pills(page)).toHaveText(['a']);
  expect(await page.evaluate(() => window.sameDocument)).toBeUndefined();
});

test('the page sets the history config in the head, before htmx starts', async ({ page }) => {
  await open(page, 1200, '/browsers');
  expect(await page.evaluate(() => [htmx.config.historyCacheSize, htmx.config.refreshOnHistoryMiss])).toEqual([
    0,
    true
  ]);
  expect(await page.evaluate(() => document.querySelector('head meta[name="htmx-config"]').content)).toContain(
    'historyCacheSize'
  );
});

test('a network failure puts the text back and says so, and Enter sends it again', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter, 'abort');
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  gate.release();
  await expect(page.locator('#filter-entry')).toHaveValue('a');
  await expect
    .poll(() => page.locator('#filter-entry').evaluate((input) => input.validationMessage))
    .toBe('The filter did not load. Try again.');
  await expect(page.locator('#filter-status')).toHaveText('The filter did not load');
  await expect(page.locator('#filter-entry')).not.toHaveAttribute('aria-busy', 'true');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['a']);
});

test('a network failure keeps what the user typed meanwhile', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter, 'abort');
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await page.locator('#filter-entry').fill('b');
  gate.release();
  await expect.poll(() => page.locator('#filter-entry').evaluate((input) => input.validationMessage)).not.toBe('');
  await expect(page.locator('#filter-entry')).toHaveValue('b');
});

test('an HTTP 500 shows the fixed message, not the page, and Enter sends the text again', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter, '500');
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  gate.release();
  await expect(page.locator('#filter-entry')).toHaveValue('a');
  await expect
    .poll(() => page.locator('#filter-entry').evaluate((input) => input.validationMessage))
    .toBe('The filter did not load. Try again.');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['a']);
  expect(requests).toHaveLength(2);
});

test('the draft comes back only into an empty box of the same swap, with its caret', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter);
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await page.locator('#filter-entry').fill('draft');
  await page.locator('#filter-entry').evaluate((input) => input.setSelectionRange(2, 4));
  gate.release();
  await expect(pills(page)).toHaveText(['a']);
  await expect(page.locator('#filter-entry')).toHaveValue('draft');
  expect(await page.locator('#filter-entry').evaluate((input) => [input.selectionStart, input.selectionEnd])).toEqual([
    2, 4
  ]);
});

test('a draft does not overwrite text that is already in the new box', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await page.evaluate(() =>
    document.body.addEventListener('htmx:afterSwap', () => (document.getElementById('filter-entry').value = 'newer'), {
      once: true
    })
  );
  const gate = hold(page, isFilter);
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await page.locator('#filter-entry').fill('draft');
  gate.release();
  await expect(pills(page)).toHaveText(['a']);
  await settled(page);
  await expect(page.locator('#filter-entry')).toHaveValue('newer');
});

test('focus that moved away from the filter during a request is not taken back', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?tag=a&tag=b');
  const gate = hold(page, (url, request) => request['hx-request'] === 'true' && !request['hx-trigger']);
  await page.getByRole('link', { name: 'Remove a' }).click();
  await gate.arrived;
  await page.getByRole('button', { name: 'List' }).focus();
  gate.release();
  await expect(pills(page)).toHaveText(['b']);
  await settled(page);
  await expect(page.locator('#filter-entry')).not.toBeFocused();
});

test('focus stays on the initiating pill link until the response, then goes to the box', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?tag=a&tag=b');
  await page.getByRole('link', { name: 'Remove a' }).focus();
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['b']);
  await expect(page.locator('#filter-entry')).toBeFocused();
});

test('a status line tells screen readers when the filters load, and the box is busy meanwhile', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await expect(page.locator('#filter-status')).toHaveAttribute('role', 'status');
  await expect(page.locator('#filter-status')).toHaveAttribute('aria-live', 'polite');
  const gate = hold(page, isFilter);
  await page.locator('#filter-entry').fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await expect(page.locator('#filter-status')).toHaveText('Loading filters');
  await expect(page.locator('#filter-entry')).toHaveAttribute('aria-busy', 'true');
  gate.release();
  await expect(page.locator('#filter-status')).toHaveText('Filters updated');
  await expect(page.locator('#filter-entry')).not.toHaveAttribute('aria-busy', 'true');
});

const box = (page) => page.locator('#filter-entry');
const options = (page) => page.locator('#filter-suggestions li');
const isSuggest = (url) => url.pathname === '/browsers/filter-suggestions';

test('typing stat lists the statuses, Down and Enter add the highlighted one as a pill', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('stat');
  await expect(options(page)).toHaveText([
    'status:all',
    'status:starting',
    'status:running',
    'status:suspended',
    'status:error',
    'status:terminated'
  ]);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['status:running']);
  await expect(page).toHaveURL(`${ORIGIN}/browsers/grid?status=running`);
  await expect(options(page)).toHaveCount(0);
});

test('suggestions do not commit by themselves, and Enter without a highlighted item commits the typed text', async ({
  page
}) => {
  const requests = await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('reg');
  await expect(options(page)).toHaveText(['region:eu']);
  await page.waitForTimeout(300);
  expect(requests).toEqual([]);
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['reg']);
});

test('Escape closes the list and keeps the text, and the list opens again only after typing', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('stat');
  await expect(options(page)).toHaveCount(6);
  await page.keyboard.press('Escape');
  await expect(options(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue('stat');
  await expect(box(page)).toHaveAttribute('aria-expanded', 'false');
  await page.waitForTimeout(300);
  await expect(options(page)).toHaveCount(0);
  await box(page).pressSequentially('u');
  await expect(options(page)).toHaveCount(6);
});

test('Tab fills the highlighted suggestion without sending a request, and moves focus on', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('team');
  await expect(options(page)).toHaveText(['team:payments']);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Tab');
  await expect(box(page)).toHaveValue('team:payments');
  await expect(box(page)).not.toBeFocused();
  await expect(options(page)).toHaveCount(0);
  await page.waitForTimeout(300);
  expect(requests).toEqual([]);
  await expect(pills(page)).toHaveCount(0);
  await box(page).focus();
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['team:payments']);
});

test('Tab without a highlighted option closes the list and moves on', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('env');
  await expect(options(page)).toHaveCount(2);
  await page.keyboard.press('Tab');
  await expect(options(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue('env');
  await expect(pills(page)).toHaveCount(0);
});
test('a click picks a suggestion, and hovering changes nothing for Enter', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('e');
  await expect(options(page)).toHaveCount(2);
  await options(page).nth(1).hover();
  await expect(options(page).nth(1)).toHaveAttribute('aria-selected', 'false');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['e']);
  await settled(page);
  await box(page).pressSequentially('reg');
  await expect(options(page)).toHaveCount(1);
  await options(page).first().click();
  await expect(pills(page)).toHaveText(['e', 'region:eu']);
});

test('Up and Down wrap around the list', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('e');
  await expect(options(page)).toHaveCount(2);
  await page.keyboard.press('ArrowUp');
  await expect(options(page).nth(1)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowDown');
  await expect(options(page).nth(0)).toHaveAttribute('aria-selected', 'true');
  await expect(box(page)).toHaveAttribute('aria-activedescendant', 'filter-option-0');
});

test('a selected pill is not offered again, and a status is offered again to replace the status', async ({ page }) => {
  await open(page, 1200, '/browsers/grid?status=running&tag=region%3Aeu');
  await box(page).pressSequentially('reg');
  await page.waitForTimeout(400);
  await expect(options(page)).toHaveCount(0);
  await box(page).fill('status:ru');
  await page.waitForTimeout(400);
  await expect(options(page)).toHaveCount(0);
  await box(page).fill('status:s');
  await expect(options(page)).toHaveText(['status:starting', 'status:suspended']);
  await options(page).nth(1).click();
  await expect(pills(page)).toHaveText(['status:suspended', 'region:eu']);
});

test('the combobox has the roles and states a screen reader needs', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await expect(box(page)).toHaveAttribute('role', 'combobox');
  await expect(box(page)).toHaveAttribute('aria-autocomplete', 'list');
  await expect(box(page)).toHaveAttribute('aria-controls', 'filter-suggestions');
  await expect(box(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('#filter-suggestions')).toHaveAttribute('role', 'listbox');
  await box(page).pressSequentially('stat');
  await expect(box(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#filter-status')).toHaveText('6 suggestions');
  await expect(options(page).first()).toHaveAttribute('role', 'option');
  await expect(options(page).first()).toHaveAttribute('id', 'filter-option-0');
  await page.keyboard.press('ArrowDown');
  await expect(box(page)).toHaveAttribute('aria-activedescendant', 'filter-option-0');
  await expect(options(page).first()).toHaveAttribute('aria-selected', 'true');
  await box(page).fill('zzz');
  await expect(page.locator('#filter-status')).toHaveText('No suggestions');
});

test('picking is dropped while a filter request runs, like Enter, and the list stays', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter);
  await box(page).fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await box(page).pressSequentially(' stat');
  await expect(options(page)).toHaveCount(6);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await options(page).nth(2).click();
  await expect(box(page)).toHaveValue('a stat');
  gate.release();
  await expect(pills(page)).toHaveText(['a']);
  expect(requests).toEqual(['/browsers/grid?filter=a']);
});

test('a suggestion request never blocks the filter request, and a late answer for old text is ignored', async ({
  page
}) => {
  await open(page, 1200, '/browsers/grid');
  const late = hold(page, isSuggest);
  await box(page).pressSequentially('e');
  await late.arrived;
  await box(page).pressSequentially('nv:p');
  await expect(options(page)).toHaveText(['env:prod']);
  late.release();
  await page.waitForTimeout(300);
  await expect(options(page)).toHaveText(['env:prod']);
  await box(page).fill('team:payments');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['team:payments']);
});

test('the previous suggestion request is aborted and only the last text is asked for', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('region:e', { delay: 40 });
  await expect(options(page)).toHaveText(['region:eu']);
  expect(asked.get(page)).toEqual(['region:e']);
});

test('Enter, Down, and Escape are ignored while an IME composes', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('stat');
  await expect(options(page)).toHaveCount(6);
  const prevented = await box(page).evaluate((input) =>
    ['ArrowDown', 'Escape', 'Enter'].map(
      (key) =>
        !input.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing: true, bubbles: true, cancelable: true }))
    )
  );
  expect(prevented).toEqual([false, false, false]);
  await expect(options(page)).toHaveCount(6);
});

const isDocument = (url, request) => request['upgrade-insecure-requests'] === '1';

test('a toolbar swap closes the list, so Down and Tab act on nothing', async ({ page }) => {
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const requests = await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter);
  await box(page).fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await box(page).pressSequentially(' stat');
  await expect(options(page)).toHaveCount(6);
  await page.keyboard.press('ArrowDown');
  gate.release();
  await expect(pills(page)).toHaveText(['a']);
  await settled(page);
  await expect(options(page)).toHaveCount(0);
  await expect(box(page)).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Tab');
  await expect(box(page)).not.toBeFocused();
  expect(errors).toEqual([]);
  expect(requests).toEqual(['/browsers/grid?filter=a']);
});

test('Shift+Tab never picks and moves focus back', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('stat');
  await expect(options(page)).toHaveCount(6);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Shift+Tab');
  await expect(box(page)).not.toBeFocused();
  await expect(options(page)).toHaveCount(0);
  expect(requests).toEqual([]);
});

test('Tab during a request closes the list and moves focus on', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter);
  await box(page).fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await box(page).pressSequentially(' stat');
  await expect(options(page)).toHaveCount(6);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Tab');
  await expect(box(page)).not.toBeFocused();
  await expect(options(page)).toHaveCount(0);
  gate.release();
});

test('Escape during the debounce or a pending request keeps the list from opening', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('reg');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await expect(options(page)).toHaveCount(0);
  expect(asked.get(page)).toEqual([]);
  const late = hold(page, isSuggest);
  await box(page).pressSequentially('i');
  await late.arrived;
  await page.keyboard.press('Escape');
  late.release();
  await page.waitForTimeout(300);
  await expect(options(page)).toHaveCount(0);
  await expect(box(page)).toHaveValue('regi');
});

test('Escape clears the live region text', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('stat');
  await expect(page.locator('#filter-status')).toHaveText('6 suggestions');
  await page.keyboard.press('Escape');
  await expect(page.locator('#filter-status')).toHaveText('');
});

test('caret keys clear the highlighted option', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  for (const key of ['Home', 'End', 'ArrowLeft', 'ArrowRight']) {
    await box(page).fill('');
    await box(page).pressSequentially('stat');
    await expect(options(page)).toHaveCount(6);
    await page.keyboard.press('ArrowDown');
    await expect(box(page)).toHaveAttribute('aria-activedescendant', 'filter-option-0');
    await page.keyboard.press(key);
    await expect(box(page)).not.toHaveAttribute('aria-activedescendant', /.*/);
    await expect(page.locator('#filter-suggestions [aria-selected=true]')).toHaveCount(0);
  }
});

test('a right-click or a drag does not pick, and a plain click does', async ({ page }) => {
  const requests = await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('stat');
  await expect(options(page)).toHaveCount(6);
  await options(page).nth(2).click({ button: 'right' });
  await options(page).nth(2).hover();
  await page.mouse.down();
  await page.mouse.move(600, 600);
  await page.mouse.up();
  await expect(pills(page)).toHaveCount(0);
  expect(requests).toEqual([]);
  await options(page).nth(2).dispatchEvent('click');
  await expect(pills(page)).toHaveText(['status:running']);
});

test('starting an IME composition closes the list', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('stat');
  await expect(options(page)).toHaveCount(6);
  await page.keyboard.press('ArrowDown');
  await box(page).dispatchEvent('compositionstart');
  await expect(options(page)).toHaveCount(0);
  await expect(box(page)).toHaveAttribute('aria-expanded', 'false');
});

test('a pick replaces the word at the caret and the query uses that word', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).fill('r env');
  await box(page).evaluate((input) => input.setSelectionRange(1, 1));
  await box(page).pressSequentially('eg');
  await expect(options(page)).toHaveText(['region:eu']);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['region:eu', 'env']);
});

test('the statuses show at once while the tag request is still running', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const late = hold(page, isSuggest);
  await box(page).pressSequentially('stat');
  await late.arrived;
  await expect(options(page)).toHaveCount(6);
  late.release();
  await expect(page.locator('#filter-status')).toHaveText('6 suggestions');
});

test('a failed tag request says so, and the statuses stay', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  hold(page, isSuggest, '500').release();
  await box(page).pressSequentially('stat');
  await expect(page.locator('#filter-status')).toHaveText('Suggestions did not load');
  await expect(options(page)).toHaveCount(6);
  await box(page).fill('zzz');
  await expect(page.locator('#filter-status')).toHaveText('No suggestions');
});

test('the tag request names the page workspace', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const sent = page.waitForRequest((request) => request.url().includes('/browsers/filter-suggestions'));
  await box(page).pressSequentially('reg');
  expect(new URL((await sent).url()).searchParams.get('w')).toBe('7');
  await expect(options(page)).toHaveText(['region:eu']);
});

test('Back closes the open list and drops a late answer', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).fill('a');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['a']);
  await settled(page);
  const late = hold(page, isSuggest);
  await box(page).pressSequentially('reg');
  await late.arrived;
  let shown = false;
  await page.exposeFunction('listShown', () => (shown = true));
  await page.evaluate(() => {
    const popup = document.getElementById('filter-suggestions');
    new MutationObserver(() => popup.querySelector('li') && window.listShown()).observe(popup, { childList: true });
  });
  const back = hold(page, isDocument);
  await page.evaluate(() => history.back());
  await back.arrived;
  late.release();
  await page.waitForTimeout(300);
  expect(shown).toBe(false);
  back.release();
});

for (const width of [390, 768, 1200]) {
  test(`an open list with a 32 character tag does not scroll the page ${width}px wide`, async ({ page }) => {
    await open(page, width, '/browsers/grid?status=running&tag=env%3Aqa&tag=team%3Apayments');
    await box(page).pressSequentially('w');
    await expect(options(page)).toHaveText([longTags[0]]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const rect = await page.locator('#filter-suggestions').boundingBox();
    expect(rect.x + rect.width).toBeLessThanOrEqual(width);
    expect(
      await options(page)
        .first()
        .evaluate((item) => item.scrollWidth > item.clientWidth || item.clientWidth > 0)
    ).toBe(true);
  });
}

for (const name of ['pagehide', 'popstate']) {
  test(`a ${name} event closes the open list`, async ({ page }) => {
    await open(page, 1200, '/browsers/grid');
    await box(page).pressSequentially('stat');
    await expect(options(page)).toHaveCount(6);
    await page.evaluate((type) => window.dispatchEvent(new Event(type)), name);
    await expect(options(page)).toHaveCount(0);
  });
}

test('a tag answer keeps the shown statuses and the highlighted one', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const late = hold(page, isSuggest);
  await box(page).pressSequentially('stat');
  await late.arrived;
  await expect(options(page)).toHaveCount(6);
  await page.keyboard.press('ArrowDown');
  late.release();
  await page.waitForTimeout(300);
  await expect(options(page).first()).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['status:all']);
});

test('a failed tag answer keeps the highlighted status and only changes the live text', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const late = hold(page, isSuggest, '500');
  await box(page).pressSequentially('stat');
  await late.arrived;
  await page.keyboard.press('ArrowDown');
  late.release();
  await expect(page.locator('#filter-status')).toHaveText('Suggestions did not load');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['status:all']);
});

test('a tag answer that arrives between mouse down and mouse up does not drop the click', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const late = hold(page, isSuggest);
  await box(page).pressSequentially('stat');
  await late.arrived;
  await options(page).nth(2).hover();
  await page.mouse.down();
  late.release();
  await page.waitForTimeout(300);
  await page.mouse.up();
  await expect(pills(page)).toHaveText(['status:running']);
});

test('moving the caret to another word drops the pending request and the replacement', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('env');
  await box(page).press('Escape');
  const late = hold(page, isSuggest);
  await box(page).pressSequentially(' reg');
  await late.arrived;
  await page.keyboard.press('Home');
  late.release();
  await page.waitForTimeout(300);
  await expect(options(page)).toHaveCount(0);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['env', 'reg']);
});

test('the live text is cleared when a click or an IME start closes the list, and Loading stays while busy', async ({
  page
}) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).pressSequentially('stat');
  await expect(page.locator('#filter-status')).toHaveText('6 suggestions');
  await box(page).click();
  await expect(page.locator('#filter-status')).toHaveText('');
  await box(page).fill('');
  await box(page).pressSequentially('stat');
  await expect(page.locator('#filter-status')).toHaveText('6 suggestions');
  await box(page).dispatchEvent('compositionstart');
  await expect(page.locator('#filter-status')).toHaveText('');
  const gate = hold(page, isFilter);
  await box(page).fill('a');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await expect(page.locator('#filter-status')).toHaveText('Loading filters');
  await box(page).pressSequentially(' stat');
  await expect(options(page)).toHaveCount(6);
  await expect(page.locator('#filter-status')).toHaveText('Loading filters');
  gate.release();
});

test('picking a suggestion keeps the old results on screen and the page loaded until the answer arrives', async ({
  page
}) => {
  await open(page, 1200, '/browsers/grid');
  await page.evaluate(() => (window.marker = 'same page'));
  const cards = page.locator('#browser-results .browser-grid-card');
  const before = await cards.count();
  expect(before).toBeGreaterThan(0);
  const gate = hold(page, isFilter);
  await box(page).pressSequentially('status:st');
  await expect(options(page)).toHaveText(['status:starting']);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await page.waitForTimeout(300);
  await expect(cards).toHaveCount(before);
  await expect(page.locator('#browser-results')).not.toBeEmpty();
  expect(await page.evaluate(() => window.marker)).toBe('same page');
  await expect(box(page)).toHaveAttribute('aria-busy', 'true');
  gate.release();
  await expect(pills(page)).toHaveText(['status:starting']);
  expect(await page.evaluate(() => window.marker)).toBe('same page');
});

test('a real mouse click on a suggestion sends one request and never loads a document', async ({ page }) => {
  const documents = [];
  page.on('request', (request) => request.isNavigationRequest() && documents.push(request.url()));
  await open(page, 1200, '/browsers/grid');
  await page.evaluate(() => (window.marker = 'same page'));
  documents.length = 0;
  const cards = page.locator('#browser-results .browser-grid-card');
  const before = await cards.count();
  const gate = hold(page, isFilter);
  await box(page).pressSequentially('status:st');
  await expect(options(page)).toHaveText(['status:starting']);
  const rect = await options(page).first().boundingBox();
  await page.mouse.move(rect.x + 20, rect.y + 5, { steps: 6 });
  await page.mouse.down();
  await page.waitForTimeout(150);
  await page.mouse.up();
  await gate.arrived;
  await page.waitForTimeout(300);
  await expect(cards).toHaveCount(before);
  expect(await page.evaluate(() => window.marker)).toBe('same page');
  expect(documents).toEqual([]);
  gate.release();
  await expect(pills(page)).toHaveText(['status:starting']);
  expect(await page.evaluate(() => window.marker)).toBe('same page');
  expect(documents).toEqual([]);
});

const COMMITS = {
  'a mouse click on a suggestion': async (page) => {
    await box(page).pressSequentially('status:st');
    await options(page).first().click();
    return 'status:starting';
  },
  'a keyboard pick': async (page) => {
    await box(page).pressSequentially('status:st');
    await expect(options(page)).toHaveCount(1);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    return 'status:starting';
  },
  'Enter': async (page) => {
    await box(page).fill('qa');
    await page.keyboard.press('Enter');
    return 'qa';
  },
  'comma': async (page) => {
    await box(page).fill('qa');
    await page.keyboard.press(',');
    return 'qa';
  }
};

for (const [name, commit] of Object.entries(COMMITS)) {
  test(`after ${name} the field keeps the text and a busy sign shows until the answer arrives`, async ({ page }) => {
    await open(page, 1200, '/browsers/grid');
    const gate = hold(page, isFilter);
    const entry = await commit(page);
    await gate.arrived;
    await page.waitForTimeout(300);
    await expect(box(page)).toHaveValue(entry);
    await expect(page.locator('.filter-busy')).toBeVisible();
    await expect(page.locator('#browser-results .browser-grid-card')).not.toHaveCount(0);
    await expect(pills(page)).toHaveCount(0);
    gate.release();
    await expect(pills(page)).toHaveText([entry]);
    await expect(box(page)).toHaveValue('');
    await expect(page.locator('.filter-busy')).toBeHidden();
  });
}

test('a failed request keeps the text in the box and shows the message', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter, '500');
  await box(page).fill('qa');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await expect(box(page)).toHaveValue('qa');
  gate.release();
  await expect(page.locator('#filter-status')).toHaveText('The filter did not load');
  await expect(box(page)).toHaveValue('qa');
  await expect(page.locator('.filter-busy')).toBeHidden();
});

for (const width of [390, 1200]) {
  test(`the open workspace menu is not covered by the filter field at ${width}px`, async ({ page }) => {
    await open(page, width, '/browsers/grid');
    await page.locator('label.workspace-switcher-trigger').click();
    const item = page.getByRole('link', { name: 'New workspace' });
    await expect(item).toBeVisible();
    const covered = await item.evaluate((link) => {
      const rect = link.getBoundingClientRect();
      const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return !link.contains(top);
    });
    expect(covered).toBe(false);
    const field = await box(page).boundingBox();
    const menu = await page.locator('.workspace-switcher-menu').boundingBox();
    expect(field.y < menu.y + menu.height && menu.y < field.y + field.height).toBe(true);
  });
}

test('the toolbar is one row high and the busy sign takes no space', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const heights = await page.evaluate(() => [
    document.getElementById('browser-toolbar').getBoundingClientRect().height,
    document.querySelector('.pillbox').getBoundingClientRect().height,
    document.getElementById('browser-view-toggle').getBoundingClientRect().height
  ]);
  expect(heights[0]).toBeLessThanOrEqual(Math.max(heights[1], heights[2]) + 1);
});

test('the busy sign sits in the input row, overlaps no pill, and the field keeps its size', async ({ page }) => {
  await open(page, 390, '/browsers/grid?status=running&tag=env%3Aqa&tag=team%3Apayments');
  const measure = () =>
    page.evaluate(() => {
      const rect = (selector) => document.querySelector(selector).getBoundingClientRect();
      const sign = rect('.pillbox .filter-busy');
      const overlaps = [...document.querySelectorAll('.filter-pill, #filter-entry')].filter((node) => {
        const other = node.getBoundingClientRect();
        return sign.left < other.right && other.left < sign.right && sign.top < other.bottom && other.top < sign.bottom;
      });
      return { overlaps: overlaps.length, height: rect('.pillbox').height, top: rect('#browser-results').top };
    });
  const idle = await measure();
  const gate = hold(page, isFilter);
  await box(page).fill('b');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await expect(page.locator('.pillbox .filter-busy')).toBeVisible();
  const busy = await measure();
  expect(busy).toEqual(idle);
  expect(busy.overlaps).toBe(0);
  gate.release();
  await expect(pills(page)).toHaveText(['status:running', 'env:qa', 'team:payments', 'b']);
});

test('text that replaces the submitted text while the request runs is kept as typed', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter);
  await box(page).fill('qa');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await box(page).press('ControlOrMeta+a');
  await page.keyboard.type('qa2');
  gate.release();
  await expect(pills(page)).toHaveText(['qa']);
  await expect(box(page)).toHaveValue('qa2');
});

test('submitted text with spaces around it leaves an empty field after the pill shows', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  await box(page).focus();
  await page.keyboard.insertText('  qa  ');
  await expect(box(page)).toHaveValue('  qa  ');
  await page.keyboard.press('Enter');
  await expect(pills(page)).toHaveText(['qa']);
  await settled(page);
  await page.waitForTimeout(200);
  await expect(box(page)).toHaveValue('');
});

test('a filter request that ends without a swap clears the busy state and the loading text', async ({ page }) => {
  await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter, '204');
  await box(page).fill('qa');
  await page.keyboard.press('Enter');
  await gate.arrived;
  await expect(box(page)).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.filter-busy')).toBeVisible();
  gate.release();
  await expect(box(page)).not.toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.filter-busy')).toBeHidden();
  await expect(page.locator('#filter-status')).toHaveText('');
  await expect(pills(page)).toHaveCount(0);
});

const submitPending = async (page, text = 'qa') => {
  await open(page, 1200, '/browsers/grid');
  const gate = hold(page, isFilter);
  await box(page).fill(text);
  await page.keyboard.press('Enter');
  await gate.arrived;
  return gate;
};

const EDITS = {
  'a paste with the same start over a selection': async (page) => {
    await box(page).press('ControlOrMeta+a');
    await page.keyboard.insertText('qa2');
  },
  'a fill': async (page) => {
    await box(page).fill('qa2');
  },
  'an autofill-like value change': async (page) => {
    await box(page).evaluate((input) => {
      input.value = 'qa2';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  },
  'a cut and an insert': async (page) => {
    await box(page).press('ControlOrMeta+a');
    await box(page).press('ControlOrMeta+x');
    await page.keyboard.insertText('qa2');
  },
  'typing before the submitted text': async (page) => {
    await box(page).press('Home');
    await page.keyboard.type('qa');
  },
  'a composition-like replace': async (page) => {
    await box(page).evaluate((input) => {
      input.setSelectionRange(0, input.value.length);
      input.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertCompositionText', bubbles: true }));
      input.value = 'qa2';
      input.dispatchEvent(new InputEvent('input', { inputType: 'insertCompositionText', bubbles: true }));
    });
  },
  'an undo of appended text': async (page) => {
    await box(page).press('End');
    await page.keyboard.type('bc');
    await box(page).press('ControlOrMeta+z');
  }
};

for (const [name, edit] of Object.entries(EDITS)) {
  test(`${name} while a request runs keeps the whole field after the swap`, async ({ page }) => {
    const gate = await submitPending(page);
    await edit(page);
    const before = await box(page).inputValue();
    gate.release();
    await expect(pills(page)).toHaveText(['qa']);
    await settled(page);
    await page.waitForTimeout(200);
    await expect(box(page)).toHaveValue(before);
  });
}

test('Tab completion that sets the value in code keeps the whole value after the swap', async ({ page }) => {
  const gate = await submitPending(page, 'tea');
  await box(page).press('End');
  await page.keyboard.type('m');
  await expect(options(page)).toHaveText(['team:payments']);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Tab');
  await expect(box(page)).toHaveValue('team:payments');
  gate.release();
  await expect(pills(page)).toHaveText(['tea']);
  await settled(page);
  await page.waitForTimeout(200);
  await expect(box(page)).toHaveValue('team:payments');
});
