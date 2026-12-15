import { createConnection } from '@playwright/mcp';
import { chromium } from 'playwright-core';
import { browserCdpUrl } from '../../vms.js';

// With the defaults, every action writes a page snapshot as a file on this
// server, and a page can offer the model tools of its own (WebMCP).
const PLAYWRIGHT_CONFIG = Object.freeze({
  browser: { isolated: false },
  snapshot: { mode: 'none' },
  codegen: 'none',
  imageResponses: 'omit',
  webmcp: false
});

// Playwright MCP is an MCP server of its own, on another SDK, so it is
// called in memory over JSON-RPC.
const openClient = async (server) => {
  const pending = new Map();
  let lastId = 0;
  const transport = {
    start: async () => {},
    close: async () => transport.onclose?.(),
    send: async (message) => {
      const settle = pending.get(message.id);
      if (!settle) return;
      pending.delete(message.id);
      settle(message);
    }
  };
  await server.connect(transport);
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++lastId;
      pending.set(id, (message) =>
        message.error ? reject(new Error(message.error.message)) : resolve(message.result)
      );
      transport.onmessage({ jsonrpc: '2.0', id, method, params });
    });
  await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'remotebrowser', version: '1.0.0' }
  });
  transport.onmessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return request;
};

const ALLOWED_TOOLS = new Set([
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_find',
  'browser_click',
  'browser_hover',
  'browser_drag',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_press_key',
  'browser_wait_for',
  'browser_tabs',
  'browser_handle_dialog'
]);

// filename writes a file on this server. isolatedContext opens a context outside
// the browser's own, with none of its sign-ins.
const HIDDEN_INPUTS = ['filename', 'isolatedContext'];

/**
 * @returns {Promise<Array<{name: string, description: string, inputSchema: any, annotations: any}>>}
 */
const listPageTools = async () => {
  const server = await createConnection(PLAYWRIGHT_CONFIG);
  try {
    const request = await openClient(server);
    const { tools } = await request('tools/list', {});
    return tools
      .filter((tool) => ALLOWED_TOOLS.has(tool.name))
      .map(({ name, description, inputSchema, annotations }) => {
        const schema = { ...inputSchema, properties: { ...inputSchema.properties } };
        for (const input of HIDDEN_INPUTS) delete schema.properties[input];
        const seeThePage = annotations?.readOnlyHint ? '' : ' To see the page after it, call browser_snapshot.';
        return { name, description: description.replace(/\.?$/, '.') + seeThePage, annotations, inputSchema: schema };
      });
  } finally {
    await server.close();
  }
};

/** @param {{cdpUrl: string, onDisconnect: () => void}} params */
const connectPlaywright = async ({ cdpUrl, onDisconnect }) => {
  const browser = await chromium.connectOverCDP(cdpUrl);
  browser.once('disconnected', onDisconnect);
  try {
    const server = await createConnection(PLAYWRIGHT_CONFIG, async () => browser.contexts()[0]);
    const request = await openClient(server);
    return {
      call: (name, args) => request('tools/call', { name, arguments: args }),
      // Over CDP this only disconnects: the browser and its pages stay.
      close: async () => {
        await server.close();
        await browser.close();
      }
    };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
};

let connect = connectPlaywright;

const setPageConnector = (connector) => {
  connect = connector;
};

// One connection per browser, kept open: a ref from browser_snapshot, such as
// e12, means nothing on a new connection.
const sessions = new Map();

const forget = (vmId, session) => {
  if (sessions.get(vmId) === session) sessions.delete(vmId);
};

const sessionFor = (vmId) => {
  const open = sessions.get(vmId);
  if (open) return open;
  const session = (async () => {
    const cdpUrl = await browserCdpUrl({ browserId: vmId });
    if (!cdpUrl) throw new Error('CDP_URL_UNAVAILABLE');
    return connect({ cdpUrl, onDisconnect: () => forget(vmId, session) });
  })();
  sessions.set(vmId, session);
  session.catch(() => forget(vmId, session));
  return session;
};

/**
 * Calls a Playwright MCP tool on a browser's current page.
 * @param {{vmId: string, name: string, args: object}} params
 * @returns {Promise<{data?: {content: any[], isError?: boolean}, error?: string}>}
 */
const callPageTool = async ({ vmId, name, args }) => {
  try {
    const session = await sessionFor(vmId);
    return { data: await session.call(name, args) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
};

const closePageSessions = async () => {
  const open = [...sessions.values()];
  sessions.clear();
  await Promise.allSettled(open.map((session) => session.then((opened) => opened.close())));
};

export { callPageTool, closePageSessions, connectPlaywright, listPageTools, setPageConnector };
