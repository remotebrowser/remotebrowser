import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { eta } from '../../render.js';
import { renderErrorPage, BROWSER_NOT_FOUND } from '../../error-page.js';
import { createCsrfToken } from '../../auth/csrf.js';
import { requireUser } from '../../middleware/auth.js';
import {
  requireWorkspaceRole,
  buildBrowsersBreadcrumbs,
  loadWorkspaceSwitcherItems,
  sharedWorkspaces,
  canTerminateBrowser
} from '../../middleware/workspace.js';
import { getBrowserInstanceByPublicId, canMoveBrowser } from '../../models/browsers.js';
import { absoluteOrigin } from '../../origin.js';
import { listBrowserPages } from '../../cdp.js';
import { listSuspendedPreviews } from '../../vms.js';
import { loadUsageSummary } from '../usage/report.js';
import { codingInstruction } from './instruction.js';
import { isLlmWorking } from '../../llm/harness.js';
import { BROWSER_APPS, OSES } from '../../vm/index.js';

export const routes = new Hono();

// Starting points for the editor. The code runs in the visitor's own tab
// (public/playground-worker.js), not on this server. While the LLM works, the
// list offers the task in natural language instead (src/llm/harness.js). Raw CDP
// has none, since the LLM may not use page.cdp, so it stays as code.
const PLAYGROUND_TEMPLATES = [
  {
    key: 'title',
    label: 'Get the page title',
    text: 'Go to NPR and print the page title',
    code: `await page.goto('https://text.npr.org/');
console.log('Title:', await page.title());`
  },
  {
    key: 'headlines',
    label: 'Extract headlines',
    text: 'Print the first 7 headlines from NPR',
    code: `await page.goto('https://text.npr.org/');
const headlines = await page.$$eval('.topic-container a.topic-title', (links) =>
  links.map((link) => link.textContent.trim())
);
headlines.slice(0, 7).map((headline, index) => console.log(\`\${index + 1}. \${headline}\`));`
  },
  {
    key: 'search',
    label: 'Fill and submit a form',
    text: 'Search for "headless browser" and show the top 5 results',
    code: `await page.goto('https://html.duckduckgo.com/html/');
await page.fill('#search_form_input_homepage', 'headless browser');
await page.click('#search_button_homepage');
await page.waitForSelector('.result');
// Links may be wrapped as //duckduckgo.com/l/?uddg=<real url>.
const results = await page.$$eval('.result:not(.result--ad) .result__a', (links) =>
  links.slice(0, 5).map((link) => ({
    title: link.textContent.trim(),
    href: new URL(link.href).searchParams.get('uddg') ?? link.href
  }))
);
for (const { title, href } of results) {
  console.log(title);
  console.log(href);
}`
  },
  {
    key: 'cdp',
    label: 'Send a raw CDP command',
    code: `const { result } = await page.cdp('Runtime.evaluate', {
  expression: 'navigator.userAgent',
  returnByValue: true
});
console.log(result.value);`
  },
  {
    key: 'custom',
    label: 'Custom task',
    text: 'Navigate to Google',
    code: `await page.goto('https://www.google.com');`
  }
];

// Same origin over websocket; http:/https: becomes ws:/wss:. The relay checks
// the session cookie, so the URL holds no secret.
const cdpUrlFor = (c, publicId) => `${absoluteOrigin(c).replace(/^http/, 'ws')}/cdp/${publicId}`;

const findBrowser = async (c) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  const result = await getBrowserInstanceByPublicId({
    workspaceId: workspace.id,
    publicId: c.req.param('browserId'),
    personalWorkspaceRepair: workspace.isPersonal ? { userId: user.id, email: user.email } : null
  });
  return result.error ? null : result.data;
};

// null for not-ready, unreachable, stopped; reverts preview too.
const listPreviewPages = async (browser) => {
  if (browser.status !== 'running' || !browser.internalBrowserId) {
    return null;
  }
  const listed = await listBrowserPages({ browserId: browser.internalBrowserId });
  if (listed.error) {
    consola.error('listBrowserPages failed:', listed.error);
    return null;
  }
  // Page-level data needed: pageId/url/title per page, not just count.
  return listed.data.map((page) => ({ pageId: page.targetId, url: page.url, title: page.title }));
};

// The screen stands in for the pages until CDP lists one: black at launch,
// then the VM screen once it can be read (see /screen in pages/view.js).
const showsScreenFor = (browser, pages) =>
  browser.status === 'starting' || (browser.status === 'running' && !pages?.length);

// The pages a suspended browser had, each with a picture saved at suspend
// time; none otherwise.
const listSuspendedPages = async (browser) =>
  browser.status === 'suspended' && browser.internalBrowserId
    ? listSuspendedPreviews({ browserId: browser.internalBrowserId })
    : [];

const configRows = ({ os, config }) => {
  const screen = config.screenResolution;
  return [
    { label: 'Operating system', value: OSES[os]?.label ?? os },
    { label: 'Browser', value: BROWSER_APPS[config.browser]?.label },
    { label: 'Screen', value: screen && `${screen.width}×${screen.height}` },
    { label: 'Screen scale', value: config.screenScale && `${config.screenScale}%` },
    { label: 'WebGL', value: typeof config.webgl === 'boolean' ? (config.webgl ? 'On' : 'Off') : null },
    { label: 'Proxy', value: config.proxy ?? 'None' }
  ].filter((row) => row.value);
};

const hasMoveTarget = (c, workspaces) => sharedWorkspaces(c.get('user'), workspaces).length > 0;

const statusBarData = (c, browser) => {
  const user = c.get('user');
  const workspace = c.get('workspace');
  // Only the creator (or an Admin/Owner) sees the Terminate, Suspend, and
  // Resume controls.
  const canTerminate = canTerminateBrowser(browser, workspace, user);
  return {
    browser,
    workspace,
    csrfToken: createCsrfToken(c),
    canTerminate,
    isConnectable: browser.status === 'running',
    statusUrl: `/browsers/${browser.publicId}/status`
  };
};

// `error` reports a failed action on this page, such as a resume.
const renderBrowser = async (c, { error = null } = {}) => {
  const user = c.get('user');
  const browser = await findBrowser(c);
  if (!browser) {
    return null;
  }
  const isCreator = browser.creatorUserId === user.id;
  const isConnectable = browser.status === 'running';
  const cdpUrl = isConnectable ? cdpUrlFor(c, browser.publicId) : null;
  const instruction = isConnectable ? codingInstruction(absoluteOrigin(c), browser.publicId) : null;
  const pages = await listPreviewPages(browser);
  // Read once, so the preamble and the examples agree.
  const naturalLanguage = isLlmWorking();
  const workspaces = await loadWorkspaceSwitcherItems(c);
  return eta.render('browsers/show', {
    ...statusBarData(c, browser),
    canMove: canMoveBrowser(browser, c.get('workspace')) && hasMoveTarget(c, workspaces),
    email: user.email,
    workspaces,
    breadcrumbs: buildBrowsersBreadcrumbs(browser.browserName),
    error,
    showsMoveNotice: c.req.query('moved') === '1' && !c.get('workspace').isPersonal && isCreator,
    // Gates the code sample and the preview column; the URL itself never
    // reaches the view.
    isConnectable,
    instruction,
    // Only the playground's worker reads it.
    cdpUrl,
    naturalLanguage,
    templates: PLAYGROUND_TEMPLATES.map(({ key, label, text, code }) => ({
      key,
      label,
      example: naturalLanguage && text ? text : code
    })),
    pages,
    showScreen: showsScreenFor(browser, pages),
    suspendedPages: await listSuspendedPages(browser),
    configRows: configRows(browser),
    // Null on failure, so the page still renders.
    usage: await loadUsageSummary({ workspaceId: c.get('workspace').id, browserInstanceId: browser.browserInstanceId }),
    // Set by secureHeaders first; the inline script reads it back for CSP.
    scriptNonce: c.get('secureHeadersNonce'),
    // GET /browsers/:browserId/pages (src/routes/browsers/pages/index.js).
    pagesUrl: `/browsers/${browser.publicId}/pages`,
    // POST /browsers/:browserId/harness (src/routes/browsers/harness.js).
    harnessUrl: `/browsers/${browser.publicId}/harness`,
    // ?t= freshens each <img> URL so browsers don't skip re-fetching.
    screenshotCacheBust: Math.floor(Date.now() / 1000),
    // Only htmx asks with this header, so JavaScript is on and the previews
    // can stream; the first load keeps static screenshots for no-JS visitors.
    live: c.req.header('HX-Request') === 'true'
  });
};

const handleShow = async (c) => {
  const html = await renderBrowser(c);
  // The previews differ for htmx requests, so caches must keep both.
  c.header('Vary', 'HX-Request');
  return html ? c.html(html) : renderErrorPage(c, 404, BROWSER_NOT_FOUND);
};

routes.get('/:browserId', requireUser, requireWorkspaceRole('User'), handleShow);

// The one poll on a browser's page, so it skips the rest of the page. It
// answers with the status line and the previews, picking up opened and closed
// pages, and when the status has changed, the buttons for the new status; the
// status line swaps them all out of band, by id (status.eta.html). Only htmx asks
// for it, so the previews always stream.
routes.get('/:browserId/status', requireUser, requireWorkspaceRole('User'), async (c) => {
  const browser = await findBrowser(c);
  if (!browser) {
    return c.text('Not found', 404);
  }
  const data = statusBarData(c, browser);
  const pages = await listPreviewPages(browser);
  let html = eta.render('browsers/status', { ...data, live: true });
  html += eta.render('browsers/preview', {
    ...data,
    showScreen: showsScreenFor(browser, pages),
    // ?t= freshens the screen's <img> URL, so each poll fetches a new one.
    screenshotCacheBust: Math.floor(Date.now() / 1000),
    pages,
    suspendedPages: await listSuspendedPages(browser),
    live: true
  });
  const shown = c.req.query('shown');
  if (shown && shown !== browser.status) {
    html += eta.render('browsers/actions', data);
    html += eta.render('browsers/tools', {
      ...data,
      canMove: canMoveBrowser(browser, c.get('workspace')) && hasMoveTarget(c, await loadWorkspaceSwitcherItems(c))
    });
    // htmx fires it on the page, which then refreshes the other parts that
    // depend on the status.
    c.header('HX-Trigger', 'browser-status-changed');
  }
  return c.html(html);
});

export { renderBrowser, configRows, PLAYGROUND_TEMPLATES };
