import { randomBytes } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { createMachine } from 'xstate';
import { testPaths, formatTestCoverage, assertTestCoverage } from '@xstate/test/paths';
import { createPlaywrightSut } from '@xstate/test/playwright';

const BASE = process.env.E2E_BASE_URL;
const GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const WRONG_CODE = 'BCDF-GHJK';
const CODE_REJECTED = 'This code is wrong or has expired. Check the code in your terminal.';
const FAIL_ONLY_ON_SERVER_ERRORS = { pageError: true, unhandledRejection: true, http: 500 };

const cliLoginMachine = createMachine({
  id: 'cliLogin',
  initial: 'loginStarted',
  states: {
    loginStarted: { on: { OPEN_LINK: { target: 'signInFirst' } } },
    signInFirst: { on: { SIGN_IN: { target: 'codeEntry' } } },
    codeEntry: {
      on: {
        CONTINUE: { target: 'confirming' },
        SUBMIT_WRONG_CODE: { target: 'codeRejected' }
      }
    },
    codeRejected: { on: { SUBMIT_CODE: { target: 'confirming' } } },
    confirming: {
      on: {
        APPROVE: { target: 'approved' },
        DENY: { target: 'denied' }
      }
    },
    denied: { on: { POLL: { target: 'cliRefused' } } },
    cliRefused: {},
    approved: {
      on: {
        POLL: { target: 'cliConnected' },
        REUSE_CODE: { target: 'usedCodeRejected' }
      }
    },
    usedCodeRejected: {},
    cliConnected: {
      on: {
        VIEW_CLIENTS: { target: 'clientListed' },
        LOG_OUT_FROM_CLI: { target: 'loggedOut' }
      }
    },
    clientListed: { on: { REVOKE: { target: 'revoked' } } },
    revoked: {},
    loggedOut: {}
  }
});

const postJson = (path, body, headers = {}) =>
  fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });

const fetchLatestNonce = async (email) => {
  const response = await fetch(`${BASE}/dev/nonces?email=${encodeURIComponent(email)}`);
  const { nonce } = await response.json();
  return nonce;
};

const noBrowserSut = { create: () => ({ send: () => {} }) };
const plan = await testPaths(cliLoginMachine, { pathGenerator: 'edges', sut: noBrowserSut });
const walks = plan.results.map((result) => result.path);
const routeOf = (path) =>
  ['loginStarted', ...path.steps.map((step) => `${step.event.type} → ${step.state.value}`)].join(' → ');

const pageSut = (page, testInfo) => {
  const suffix = randomBytes(4).toString('hex');
  const email = `e2e-model-cli-login-${suffix}@example.com`;
  const deviceName = `e2e-laptop-${suffix}`;
  let started;
  let poll;
  let token;
  const browsersStatus = async () =>
    (await fetch(`${BASE}/api/v1/browsers`, { headers: { Authorization: `Bearer ${token}` } })).status;
  const submitCode = async (page, code) => {
    await page.getByLabel('Code').fill(code);
    await page.getByRole('button', { name: 'Continue' }).click();
  };
  const expectNoSession = async (page) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Browsers', exact: true })).toBeVisible();
    await expect(page.locator('[id^="cli-session-link-"]')).toHaveCount(0);
    expect(await browsersStatus()).toBe(401);
  };
  return createPlaywrightSut(page, {
    testInfo,
    step: (name, body) => test.step(name, body),
    // A wrong code answers 400 by design, so only server errors fail a step.
    oracles: FAIL_ONLY_ON_SERVER_ERRORS,
    reset: async (page) => {
      await page.context().clearCookies();
      // What `remotebrowser login` does first.
      started = await (await postJson('/api/v1/auth/device', { device_name: deviceName })).json();
    },
    events: {
      OPEN_LINK: (page) => page.goto(started.verification_uri_complete),
      SIGN_IN: async (page) => {
        await page.getByLabel('Email').fill(email);
        await page.getByRole('button', { name: 'Continue' }).click();
        await expect(page.getByText('To sign in, click the link sent to')).toBeVisible();
        await page.goto(`/continue?nonce=${await fetchLatestNonce(email)}`);
        await page.getByRole('button', { name: 'Sign In' }).click();
      },
      CONTINUE: (page) => page.getByRole('button', { name: 'Continue' }).click(),
      SUBMIT_WRONG_CODE: (page) => submitCode(page, WRONG_CODE),
      SUBMIT_CODE: (page) => submitCode(page, started.user_code),
      APPROVE: (page) => page.getByRole('button', { name: 'Approve' }).click(),
      DENY: (page) => page.getByRole('button', { name: 'Deny' }).click(),
      // Once, as the CLI polls only after its interval.
      POLL: async () => {
        const response = await postJson('/api/v1/auth/token', { grant_type: GRANT, device_code: started.device_code });
        poll = { status: response.status, body: await response.json() };
        token = poll.body.access_token;
      },
      REUSE_CODE: async (page) => {
        await page.goto('/activate');
        await submitCode(page, started.user_code);
      },
      VIEW_CLIENTS: (page) => page.goto('/'),
      REVOKE: async (page) => {
        await page.getByRole('link', { name: `CLI on ${deviceName}` }).click();
        await expect(page.getByRole('heading', { name: `CLI on ${deviceName}` })).toBeVisible();
        await page.getByRole('button', { name: 'Revoke' }).click();
      },
      // What `remotebrowser logout` does.
      LOG_OUT_FROM_CLI: async () => {
        const response = await fetch(`${BASE}/api/v1/auth/revoke`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` }
        });
        expect(response.ok).toBe(true);
      }
    },
    states: {
      loginStarted: () => {
        expect(started.verification_uri).toBe(`${BASE}/activate`);
      },
      signInFirst: async (page) => {
        await expect(page).toHaveURL('/signin');
        await expect(page.getByLabel('Email')).toBeVisible();
      },
      codeEntry: async (page) => {
        await expect(page).toHaveURL(`/activate?code=${started.user_code}`);
        await expect(page.getByLabel('Code')).toHaveValue(started.user_code);
        await expect(page.getByRole('alert')).toHaveCount(0);
      },
      codeRejected: async (page) => {
        await expect(page.getByRole('alert')).toHaveText(CODE_REJECTED);
        await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
      },
      confirming: async (page) => {
        await expect(page.getByRole('heading', { name: 'Approve the CLI login?' })).toBeVisible();
        await expect(page.getByText(deviceName)).toBeVisible();
        await expect(page.getByText('30 days')).toBeVisible();
      },
      denied: async (page) => {
        await expect(page.getByRole('heading', { name: 'CLI login denied' })).toBeVisible();
      },
      cliRefused: () => {
        expect(poll.status).toBe(400);
        expect(poll.body.error).toBe('access_denied');
        expect(poll.body.access_token).toBeUndefined();
      },
      approved: async (page) => {
        await expect(page.getByRole('heading', { name: 'CLI login approved' })).toBeVisible();
      },
      usedCodeRejected: async (page) => {
        await expect(page.getByRole('alert')).toHaveText(CODE_REJECTED);
        await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
      },
      cliConnected: async () => {
        expect(poll.status).toBe(200);
        expect(token).toMatch(/^rb-cli-/);
        expect(await browsersStatus()).toBe(200);
      },
      clientListed: async (page) => {
        await expect(page.getByRole('link', { name: `CLI on ${deviceName}` })).toBeVisible();
      },
      revoked: async (page) => {
        await expect(page).toHaveURL('/');
        await expectNoSession(page);
      },
      loggedOut: (page) => expectNoSession(page)
    }
  });
};

test.describe('CLI login model', () => {
  test('the walks cover every state and transition', async ({}, testInfo) => {
    await testInfo.attach('coverage', {
      body: `${walks.length} walks\n${walks.map(routeOf).join('\n')}\n\n${formatTestCoverage(plan.coverage)}`,
      contentType: 'text/plain'
    });
    assertTestCoverage(plan.coverage, { states: 1, transitions: 1 });
  });
  walks.forEach((path, i) => {
    test(`walk ${i + 1}: ${routeOf(path)}`, async ({ page }, testInfo) => {
      await testPaths(cliLoginMachine, { paths: [path], sut: pageSut(page, testInfo) });
    });
  });
});
