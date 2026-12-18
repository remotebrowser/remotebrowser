import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { test, expect } from '@playwright/test';
import { createMachine } from 'xstate';
import { testPaths, formatTestCoverage, assertTestCoverage } from '@xstate/test/paths';
import { createPlaywrightSut } from '@xstate/test/playwright';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const BASE = process.env.E2E_BASE_URL;
const RESOURCE = `${BASE}/mcp`;
const RESOURCE_METADATA = `${BASE}/.well-known/oauth-protected-resource/mcp`;
const STATE = 'e2e-state';
const FAIL_ONLY_ON_SERVER_ERRORS = { pageError: true, unhandledRejection: true, http: 500 };

const mcpLoginMachine = createMachine({
  id: 'mcpLogin',
  initial: 'signedOut',
  context: { shared: false, chosen: 'personal' },
  states: {
    signedOut: { on: { SIGN_IN: { target: 'consent' } } },
    consent: {
      on: {
        ADD_WORKSPACE: ({ context }) =>
          context.shared ? undefined : { target: 'consent', context: { ...context, shared: true } },
        CONNECT: ({ context }) => ({
          target: 'codeReceived',
          context: { ...context, chosen: context.shared ? 'shared' : 'personal' }
        }),
        CONNECT_TO_PERSONAL: ({ context }) =>
          context.shared ? { target: 'codeReceived', context: { ...context, chosen: 'personal' } } : undefined,
        // With a shared workspace, only the steps where the chosen workspace shows.
        DENY: ({ context }) => (context.shared ? undefined : { target: 'denied' })
      }
    },
    denied: { on: { START_AGAIN: { target: 'consent' } } },
    codeReceived: {
      on: {
        REDEEM: { target: 'connected' },
        REDEEM_WITH_WRONG_VERIFIER: ({ context }) => (context.shared ? undefined : { target: 'codeBurned' }),
        REOPEN_CONSENT: ({ context }) => (context.shared ? undefined : { target: 'loginExpired' })
      }
    },
    codeBurned: { on: { START_AGAIN: { target: 'consent' } } },
    loginExpired: {},
    connected: {
      on: {
        REPLAY_CODE: ({ context }) => (context.shared ? undefined : { target: 'connected' }),
        VIEW_CLIENTS: ({ context }) => {
          if (context.shared && context.chosen === 'personal') return { target: 'clientInOtherWorkspace' };
          return { target: 'clientListed' };
        }
      }
    },
    clientInOtherWorkspace: { on: { SWITCH_TO_PERSONAL: { target: 'clientListed' } } },
    clientListed: {
      on: {
        REVOKE: { target: 'revoked' },
        USE_API_KEY: ({ context }) => (context.shared ? undefined : { target: 'keyRefused' })
      }
    },
    keyRefused: {},
    revoked: { on: { START_AGAIN: ({ context }) => (context.shared ? undefined : { target: 'consent' }) } }
  }
});

const startLoopbackClient = async () => {
  const client = {};
  client.server = createServer((req, res) => {
    if (req.url === '/client.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ client_id: client.id, client_name: client.name, redirect_uris: [client.redirectUri] }));
      return;
    }
    const url = new URL(req.url, client.redirectUri);
    if (url.pathname === '/callback') {
      res.writeHead(302, { location: `${client.finalUri}${url.search}` }).end();
      return;
    }
    res.end('You can close this tab.');
  });
  await new Promise((resolve) => client.server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${client.server.address().port}`;
  client.id = `${origin}/client.json`;
  client.redirectUri = `${origin}/callback`;
  client.finalUri = `http://localhost:${client.server.address().port}/done`;
  return client;
};

const freshClientName = () => `e2e-agent-${randomBytes(4).toString('hex')}`;

let client;
test.beforeAll(async () => {
  client = await startLoopbackClient();
});
test.afterAll(() => client.server.close());

const fetchLatestNonce = async (email) => {
  const response = await fetch(`${BASE}/dev/nonces?email=${encodeURIComponent(email)}`);
  const { nonce } = await response.json();
  return nonce;
};

const discover = async () => {
  const unauthorized = await fetch(RESOURCE, { method: 'POST', body: '{}' });
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}"`);
  const resource = await (await fetch(RESOURCE_METADATA)).json();
  expect(resource.resource).toBe(RESOURCE);
  const issuer = await (
    await fetch(`${resource.authorization_servers[0]}/.well-known/oauth-authorization-server`)
  ).json();
  expect(issuer.client_id_metadata_document_supported).toBe(true);
  return issuer;
};

const connectMcp = async (token) => {
  const mcp = new Client({ name: 'e2e', version: '1.0.0' });
  const headers = { Authorization: `Bearer ${token}` };
  await mcp.connect(new StreamableHTTPClientTransport(new URL(RESOURCE), { requestInit: { headers } }));
  return mcp;
};

const noBrowserSut = { create: () => ({ send: () => {} }) };
const plan = await testPaths(mcpLoginMachine, { pathGenerator: 'edges', sut: noBrowserSut });
const walks = plan.results.map((result) => result.path);
const routeOf = (path) =>
  ['signedOut', ...path.steps.map((step) => `${step.event.type} → ${step.state.value}`)].join(' → ');

const SEEDED_BROWSERS = 2;

const pageSut = (page, testInfo) => {
  const email = `e2e-model-mcp-login-${randomBytes(4).toString('hex')}@example.com`;
  const sharedName = `Team ${randomBytes(2).toString('hex')}`;
  let issuer;
  let verifier;
  let consentUrl;
  let code;
  let token;
  let apiKey;
  const startLogin = async (page) => {
    verifier = randomBytes(32).toString('base64url');
    const authorize = new URL(issuer.authorization_endpoint);
    authorize.search = new URLSearchParams({
      response_type: 'code',
      client_id: client.id,
      redirect_uri: client.redirectUri,
      state: STATE,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      resource: RESOURCE
    }).toString();
    await page.goto(authorize.toString());
  };
  const redeem = (codeVerifier) =>
    fetch(issuer.token_endpoint, {
      method: 'POST',
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: client.id,
        redirect_uri: client.redirectUri,
        code_verifier: codeVerifier,
        resource: RESOURCE
      })
    });
  const expectCodeRejected = async (codeVerifier) => {
    const response = await redeem(codeVerifier);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe('invalid_grant');
  };
  const callback = (page) => new URL(page.url()).searchParams;
  const connect = async (page) => {
    consentUrl = page.url();
    await page.getByRole('button', { name: 'Connect' }).click();
    await page.waitForURL(`${client.finalUri}?**`);
    code = callback(page).get('code');
  };
  const clientRow = (page) => page.getByRole('row', { name: client.name });
  return createPlaywrightSut(page, {
    testInfo,
    step: (name, body) => test.step(name, body),
    oracles: FAIL_ONLY_ON_SERVER_ERRORS,
    reset: async (page) => {
      await page.context().clearCookies();
      client.name = freshClientName();
      issuer = await discover();
      await startLogin(page);
    },
    events: {
      SIGN_IN: async (page) => {
        await page.getByLabel('Email').fill(email);
        await page.getByRole('button', { name: 'Continue' }).click();
        await expect(page.getByText('To sign in, click the link sent to')).toBeVisible();
        await page.goto(`/continue?nonce=${await fetchLatestNonce(email)}`);
        await page.getByRole('button', { name: 'Sign In' }).click();
      },
      ADD_WORKSPACE: async (page) => {
        expect((await page.request.post('/dev/browsers?count=' + SEEDED_BROWSERS)).ok()).toBe(true);
        const other = await page.context().newPage();
        await other.goto('/workspaces/create');
        await other.getByLabel('Workspace name').fill(sharedName);
        await other.getByRole('button', { name: 'Create workspace' }).click();
        await expect(other).toHaveURL('/workspace');
        await other.close();
        await page.reload();
      },
      CONNECT: (page) => connect(page),
      CONNECT_TO_PERSONAL: async (page) => {
        await page.getByLabel('Workspace').selectOption({ label: 'Personal workspace' });
        await connect(page);
      },
      DENY: async (page) => {
        await page.getByRole('button', { name: 'Deny' }).click();
        await page.waitForURL(`${client.finalUri}?**`);
      },
      START_AGAIN: (page) => startLogin(page),
      REDEEM: async () => {
        const response = await redeem(verifier);
        expect(response.status).toBe(200);
        const issued = await response.json();
        expect(issued.token_type).toBe('Bearer');
        token = issued.access_token;
      },
      REDEEM_WITH_WRONG_VERIFIER: () => expectCodeRejected(randomBytes(32).toString('base64url')),
      REOPEN_CONSENT: (page) => page.goto(consentUrl),
      REPLAY_CODE: () => expectCodeRejected(verifier),
      VIEW_CLIENTS: (page) => page.goto('/'),
      SWITCH_TO_PERSONAL: async (page) => {
        await page.goto('/workspaces');
        await page.getByRole('row', { name: 'Personal' }).getByRole('button', { name: 'Switch' }).click();
      },
      USE_API_KEY: async (page) => {
        await page.getByRole('link', { name: 'New API key' }).click();
        await page.getByRole('button', { name: 'Generate' }).click();
        await page.getByRole('button', { name: 'View Key' }).click();
        apiKey = await page.locator('.api-key-value').innerText();
      },
      REVOKE: async (page) => {
        await page.getByRole('link', { name: client.name }).click();
        await page.getByRole('button', { name: 'Revoke' }).click();
      }
    },
    states: {
      signedOut: async (page) => {
        await expect(page).toHaveURL('/signin');
        await expect(page.getByLabel('Email')).toBeVisible();
      },
      consent: async (page, { context }) => {
        await expect(page.getByRole('heading', { name: `Connect ${client.name}?` })).toBeVisible();
        await expect(page.getByText('30 days')).toBeVisible();
        await expect(page.getByText(email)).toBeVisible();
        const workspace = page.getByLabel('Workspace');
        if (!context.shared) {
          await expect(workspace).toHaveCount(0);
          return;
        }
        // Creating a workspace makes it the active one, so it comes preselected.
        await expect(workspace.locator('option')).toHaveText(['Personal workspace', sharedName]);
        await expect(workspace.locator('option:checked')).toHaveText(sharedName);
      },
      denied: async (page) => {
        expect(callback(page).get('error')).toBe('access_denied');
        expect(callback(page).get('state')).toBe(STATE);
        expect(callback(page).get('code')).toBeNull();
      },
      codeReceived: async (page) => {
        expect(callback(page).get('code')).toBeTruthy();
        expect(callback(page).get('state')).toBe(STATE);
      },
      codeBurned: () => expectCodeRejected(verifier),
      loginExpired: async (page) => {
        await expect(page.getByRole('heading', { name: 'Login expired' })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Connect' })).toHaveCount(0);
      },
      connected: async (page, { context }) => {
        const mcp = await connectMcp(token);
        const { tools } = await mcp.listTools();
        expect(tools.map((tool) => tool.name)).toContain('list_browsers');
        const listed = await mcp.callTool({ name: 'list_browsers', arguments: {} });
        const seeded = context.shared && context.chosen === 'personal' ? SEEDED_BROWSERS : 0;
        expect(listed.structuredContent.browsers).toHaveLength(seeded);
        await mcp.close();
        const rest = await fetch(`${BASE}/api/v1/browsers`, { headers: { Authorization: `Bearer ${token}` } });
        expect(rest.status).toBe(401);
      },
      clientListed: async (page) => {
        await expect(clientRow(page)).toContainText('MCP');
      },
      // The dashboard lists only the active workspace's clients.
      clientInOtherWorkspace: async (page) => {
        await expect(page).toHaveURL('/');
        await expect(page.getByLabel('Breadcrumb').getByRole('link', { name: sharedName })).toBeVisible();
        await expect(clientRow(page)).toHaveCount(0);
      },
      keyRefused: async () => {
        const response = await fetch(RESOURCE, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}` },
          body: '{}'
        });
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toBe(`Bearer resource_metadata="${RESOURCE_METADATA}"`);
      },
      revoked: async (page) => {
        await expect(page).toHaveURL('/');
        await expect(clientRow(page)).toHaveCount(0);
        await expect(connectMcp(token)).rejects.toThrow();
      }
    }
  });
};

test.describe('MCP login model', () => {
  test('the walks cover every state and transition', async ({}, testInfo) => {
    await testInfo.attach('coverage', {
      body: `${walks.length} walks\n${walks.map(routeOf).join('\n')}\n\n${formatTestCoverage(plan.coverage)}`,
      contentType: 'text/plain'
    });
    assertTestCoverage(plan.coverage, { states: 1, transitions: 1 });
  });
  walks.forEach((path, i) => {
    test(`walk ${i + 1}: ${routeOf(path)}`, async ({ page }, testInfo) => {
      await testPaths(mcpLoginMachine, { paths: [path], sut: pageSut(page, testInfo) });
    });
  });
});
