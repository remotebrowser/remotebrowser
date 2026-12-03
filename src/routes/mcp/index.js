import { Hono } from 'hono';
import { consola } from 'consola/basic';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { requireApiKey } from '../../middleware/apikey.js';
import { absoluteOrigin } from '../../origin.js';
import { listBrowserInstancesByWorkspace, getBrowserInstanceByPublicId } from '../../models/browsers.js';
import { LISTED_STATUSES, describeBrowser } from '../api/views.js';

// The MCP server, over Streamable HTTP (docs/mcp.md). It is stateless: each
// POST builds a server for the key's user and workspace, so tools reach only
// what the same key reaches through the REST API.

export const routes = new Hono();

// A page on another site must not reach the server from the user's browser
// (the MCP spec's advice against DNS rebinding). Clients outside a browser
// send no Origin.
const sameOriginOnly = async (c, next) => {
  const origin = c.req.header('Origin');
  if (origin && origin !== absoluteOrigin(c)) return c.json({ error: 'This origin is not allowed.' }, 403);
  await next();
};

routes.use('*', sameOriginOnly, requireApiKey);

const BROWSER_FIELDS = {
  browser_id: z.string(),
  status: z.enum(['starting', 'running', 'suspended', 'error', 'terminated']),
  description: z.string(),
  os: z.string(),
  creation_timestamp: z.number().nullable()
};

const result = (data) => ({ structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] });

const failure = (message) => ({ isError: true, content: [{ type: 'text', text: message }] });

const logError = (message, error) => consola.error(message, { 'event.domain': 'mcp', 'error.type': String(error) });

const buildServer = ({ workspace }) => {
  const server = new McpServer({ name: 'remotebrowser', version: '1.0.0' });

  server.registerTool(
    'list_browsers',
    {
      description: 'List the starting and running browsers in this workspace.',
      outputSchema: { browsers: z.array(z.object(BROWSER_FIELDS)) },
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
      inputSchema: { browser_id: z.string().describe('The browser ID, such as B5xqk2m.') },
      outputSchema: BROWSER_FIELDS,
      annotations: { readOnlyHint: true }
    },
    async ({ browser_id }) => {
      const found = await getBrowserInstanceByPublicId({ workspaceId: workspace.id, publicId: browser_id });
      if (found.error) {
        logError('MCP could not read a browser', found.error);
        return failure('Unable to read the browser. Please try again.');
      }
      if (!found.data) return failure('Browser not found.');
      return result(describeBrowser(found.data));
    }
  );

  return server;
};

routes.post('/', async (c) => {
  const server = buildServer({ workspace: c.get('workspace') });
  // JSON responses, not SSE streams: every tool answers in one reply.
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(c.req.raw);
  } finally {
    await server.close();
  }
});

// No session to end and no stream to open, so only POST is served.
routes.on(['GET', 'DELETE'], '/', (c) => {
  c.header('Allow', 'POST');
  return c.json({ error: 'Method not allowed.' }, 405);
});
