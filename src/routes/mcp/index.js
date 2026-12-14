import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { z } from 'zod';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { requireMcpToken } from '../../middleware/apikey.js';
import { absoluteOrigin } from '../../origin.js';
import { listBrowserInstancesByWorkspace } from '../../models/browsers.js';
import { BROWSER_APPS, DEFAULT_BROWSER_APP, DEFAULT_OS, OSES } from '../../vm/index.js';
import { SCREEN_RESOLUTIONS, SCREEN_SCALES } from '../browsers/launch.js';
import { LISTED_STATUSES, configResponse, describeBrowser } from '../api/views.js';
import { readSettings, launch, loadBrowser, terminate, suspend, resume, configure } from '../api/actions.js';
import { callPageTool } from './page.js';

export const routes = new Hono();

// A page on another site must not reach the server from the user's browser
// (the MCP spec's advice against DNS rebinding). Clients outside a browser
// send no Origin.
const sameOriginOnly = async (c, next) => {
  const origin = c.req.header('Origin');
  if (origin && origin !== absoluteOrigin(c)) return c.json({ error: 'This origin is not allowed.' }, 403);
  await next();
};

// A 401 tells the client where to log in (RFC 9728), so it can start the
// browser login on its own.
const pointToLogin = async (c, next) => {
  await next();
  if (c.res.status === 401) {
    c.res.headers.set(
      'WWW-Authenticate',
      `Bearer resource_metadata="${absoluteOrigin(c)}/.well-known/oauth-protected-resource/mcp"`
    );
  }
};

routes.use('*', sameOriginOnly, pointToLogin, requireMcpToken);

const BROWSER_ID = z.string().describe('The browser ID, such as B5xqk2m.');

const BROWSER_FIELDS = z.object({
  browser_id: z.string(),
  status: z.enum(['starting', 'running', 'suspended', 'error', 'terminated']),
  description: z.string(),
  os: z.string(),
  creation_timestamp: z.number().nullable()
});

const result = (data) => ({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] });

const failure = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });

const actionFailure = ({ message, browserId, browserStatus, retryAfterSeconds }) =>
  failure(
    [
      message,
      browserId ? `Browser ${browserId} is ${browserStatus}.` : '',
      retryAfterSeconds !== undefined ? `Try again in ${retryAfterSeconds} seconds.` : ''
    ]
      .filter(Boolean)
      .join(' ')
  );

const logError = (message, error) => consola.error(message, { 'event.domain': 'mcp', 'error.type': String(error) });

const STATE = z.object({ browser_id: z.string(), status: BROWSER_FIELDS.shape.status });
const CONFIG = z.object({ browser_id: z.string(), proxy: z.string().nullable() });

const PROXY = z
  .string()
  .nullable()
  .describe('A proxy URL that starts with http://, socks4://, or socks5://, or null to connect directly.');

const CHANGES = { readOnlyHint: false, destructiveHint: false };

const PAGE_READS = { readOnlyHint: true, openWorldHint: true };
const PAGE_CHANGES = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

const NOT_RUNNING_HINTS = { starting: 'Try again when it runs.', suspended: 'Resume it first.' };

const LAUNCH_WAIT_MS = 60000;
const LAUNCH_POLL_MS = 1000;

const waitUntilStarted = async ({ workspace, browserId }) => {
  const deadline = Date.now() + LAUNCH_WAIT_MS;
  for (;;) {
    const browser = await loadBrowser({ workspace, browserId });
    if (browser.error || browser.data.status !== 'starting' || Date.now() >= deadline) return browser;
    await new Promise((resolve) => setTimeout(resolve, LAUNCH_POLL_MS));
  }
};

const buildServer = ({ user, workspace, logAttributes }) => {
  const logAction = (message, browser) =>
    consola.info(message, {
      'event.domain': 'mcp',
      'user.id': user.id,
      'workspace.id': workspace.id,
      'browser.public_id': browser.publicId,
      ...logAttributes
    });

  const server = new McpServer({ name: 'remotebrowser', version: '1.0.0' });

  server.registerTool(
    'list_browsers',
    {
      description: 'List the starting and running browsers in this workspace.',
      outputSchema: z.object({ browsers: z.array(BROWSER_FIELDS) }),
      annotations: { readOnlyHint: true }
    },
    async () => {
      const listed = await listBrowserInstancesByWorkspace({ workspaceId: workspace.id });
      if (listed.error) {
        logError('MCP could not list the browsers', listed.error);
        return failure('Unable to list the browsers. Please try again.');
      }
      const browsers = listed.data.filter((browser) => LISTED_STATUSES.has(browser.status)).map(describeBrowser);
      return result({ browsers });
    }
  );

  server.registerTool(
    'get_browser',
    {
      description: 'Get a browser by its ID: its status, description, OS, and launch time.',
      inputSchema: z.object({ browser_id: BROWSER_ID }),
      outputSchema: BROWSER_FIELDS.extend({ proxy: z.string().nullable() }),
      annotations: { readOnlyHint: true }
    },
    async ({ browser_id }) => {
      const found = await loadBrowser({ workspace, browserId: browser_id });
      if (found.error) return actionFailure(found.error);
      return result({ ...describeBrowser(found.data), ...configResponse(found.data, found.data.config) });
    }
  );

  server.registerTool(
    'launch_browser',
    {
      description:
        'Launch a new browser in this workspace. By default it waits until the browser runs, up to a minute; ' +
        'a browser still starting after that is returned with status "starting". Every setting is optional.',
      inputSchema: z.object({
        name: z.string().optional().describe('A name, 1 to 80 characters. Random by default.'),
        description: z.string().optional().describe('What the browser is for, up to 140 characters.'),
        os: z
          .string()
          .optional()
          .describe(`One of ${Object.keys(OSES).join(', ')}. The default is ${DEFAULT_OS}.`),
        browser: z
          .string()
          .optional()
          .describe(`One of ${Object.keys(BROWSER_APPS).join(', ')}. The default is ${DEFAULT_BROWSER_APP}.`),
        screen_resolution: z
          .string()
          .optional()
          .describe(`One of ${SCREEN_RESOLUTIONS.map((resolution) => resolution.value).join(', ')}.`),
        screen_scale: z
          .number()
          .optional()
          .describe(`A percent, one of ${SCREEN_SCALES.map((scale) => scale.scale).join(', ')}.`),
        webgl: z.boolean().optional().describe('Whether to draw WebGL, on the CPU. True by default.'),
        proxy: PROXY.optional(),
        wait: z.boolean().optional().describe('Whether to wait until the browser runs. True by default.')
      }),
      outputSchema: STATE,
      annotations: { ...CHANGES, idempotentHint: false }
    },
    async ({ wait = true, ...input }) => {
      const settings = readSettings(
        Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
        {
          launch: true
        }
      );
      if (settings.error) return actionFailure(settings.error);
      const launched = await launch({ user, workspace, settings: settings.data });
      if (launched.error) return actionFailure(launched.error);
      logAction('MCP browser launched', launched.data);
      const browserId = launched.data.publicId;
      if (!wait) return result({ browser_id: browserId, status: 'starting' });
      const started = await waitUntilStarted({ workspace, browserId });
      // A browser that fails to start is terminated, and a terminated browser is not found.
      if (started.error?.status === 404) return failure(`Browser ${browserId} failed to start.`);
      if (started.error) return actionFailure(started.error);
      return result({ browser_id: browserId, status: started.data.status });
    }
  );

  server.registerTool(
    'suspend_browser',
    {
      description: 'Suspend a running browser: save its state and stop it, so it can be resumed where it left off.',
      inputSchema: z.object({ browser_id: BROWSER_ID }),
      outputSchema: STATE,
      annotations: { ...CHANGES, idempotentHint: true }
    },
    async ({ browser_id }) => {
      const suspended = await suspend({ user, workspace, browserId: browser_id });
      if (suspended.error) return actionFailure(suspended.error);
      logAction('MCP browser suspended', suspended.data);
      return result({ browser_id, status: 'suspended' });
    }
  );

  server.registerTool(
    'resume_browser',
    {
      description: 'Resume a suspended browser where it left off.',
      inputSchema: z.object({ browser_id: BROWSER_ID }),
      outputSchema: STATE,
      annotations: { ...CHANGES, idempotentHint: true }
    },
    async ({ browser_id }) => {
      const resumed = await resume({ user, workspace, browserId: browser_id });
      if (resumed.error) return actionFailure(resumed.error);
      logAction('MCP browser resumed', resumed.data);
      return result({ browser_id, status: 'running' });
    }
  );

  server.registerTool(
    'configure_browser',
    {
      description: 'Change the proxy of a running browser. This ends its open connections, so requests in flight fail.',
      inputSchema: z.object({ browser_id: BROWSER_ID, proxy: PROXY }),
      outputSchema: CONFIG,
      annotations: { ...CHANGES, idempotentHint: true }
    },
    async ({ browser_id, proxy }) => {
      const settings = readSettings({ proxy });
      if (settings.error) return actionFailure(settings.error);
      const configured = await configure({ user, workspace, browserId: browser_id, settings: settings.data });
      if (configured.error) return actionFailure(configured.error);
      logAction('MCP browser configured', configured.data.browser);
      return result(configResponse(configured.data.browser, configured.data.config));
    }
  );

  server.registerTool(
    'terminate_browser',
    {
      description: 'Terminate a browser. This cannot be undone: it stops at once and can never be reached again.',
      inputSchema: z.object({ browser_id: BROWSER_ID }),
      outputSchema: STATE,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
    },
    async ({ browser_id }) => {
      const terminated = await terminate({ user, workspace, browserId: browser_id });
      if (terminated.error) return actionFailure(terminated.error);
      logAction('MCP browser terminated', terminated.data);
      return result({ browser_id, status: 'terminated' });
    }
  );

  const pageTool = async ({ browserId, name, args }) => {
    const found = await loadBrowser({ workspace, browserId });
    if (found.error) return actionFailure(found.error);
    const { status } = found.data;
    if (status !== 'running') {
      return failure([`Browser ${browserId} is ${status}.`, NOT_RUNNING_HINTS[status]].filter(Boolean).join(' '));
    }
    const called = await callPageTool({ vmId: found.data.internalBrowserId, name, args });
    if (called.error) {
      logError('MCP could not reach a browser page', called.error);
      return failure(`Unable to reach browser ${browserId}. Please try again.`);
    }
    logAction(`MCP ${name} called`, found.data);
    return { content: called.data.content, ...(called.data.isError ? { isError: true } : {}) };
  };

  server.registerTool(
    'browser_navigate',
    {
      description: 'Open a URL in the current tab of a running browser. To read the page, call browser_snapshot next.',
      inputSchema: z.object({ browser_id: BROWSER_ID, url: z.string().describe('The URL to open.') }),
      annotations: PAGE_CHANGES
    },
    ({ browser_id, url }) => pageTool({ browserId: browser_id, name: 'browser_navigate', args: { url } })
  );

  server.registerTool(
    'browser_snapshot',
    {
      description:
        'Read the current page of a running browser as an accessibility tree: its text, links, and form ' +
        'fields. Each element has a ref, such as e12, that names it until the page changes.',
      inputSchema: z.object({
        browser_id: BROWSER_ID,
        target: z.string().optional().describe('A ref from an earlier snapshot, to read only that element.'),
        depth: z.number().int().positive().optional().describe('How many levels of the tree to read.')
      }),
      annotations: PAGE_READS
    },
    ({ browser_id, ...args }) => pageTool({ browserId: browser_id, name: 'browser_snapshot', args })
  );

  return server;
};

const handler = createMcpHandler(({ authInfo }) => buildServer(authInfo.extra), {
  onerror: (error) => logError('MCP could not serve a request', error)
});

// The token was checked by requireMcpToken; the SDK only carries its result.
routes.post('/', (c) =>
  handler.fetch(c.req.raw, {
    authInfo: {
      token: '',
      clientId: '',
      scopes: [],
      extra: { user: c.get('user'), workspace: c.get('workspace'), logAttributes: c.get('credentialLogAttributes') }
    }
  })
);

routes.on(['GET', 'DELETE'], '/', (c) => {
  c.header('Allow', 'POST');
  return c.json({ error: 'Method not allowed.' }, 405);
});
