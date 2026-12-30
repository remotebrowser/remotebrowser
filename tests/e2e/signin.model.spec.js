import { test, expect } from '@playwright/test';
import { createMachine } from 'xstate';
import { testPaths, formatTestCoverage, assertTestCoverage } from '@xstate/test/paths';
import { createPlaywrightSut } from '@xstate/test/playwright';

const EMAIL = 'e2e-model-signin@example.com';
const EMAIL_ONLY_THE_BROWSER_ACCEPTS = 'someone@localhost';
const OTHER_EMAIL = 'e2e-model-signin-other@example.com';
const FAIL_ONLY_ON_SERVER_ERRORS = { pageError: true, unhandledRejection: true, http: 500 };

const signOut = ({ context }) => ({ target: 'signedOut', context: { ...context, cookieCaptured: true } });

const signInMachine = createMachine({
  id: 'signIn',
  initial: 'signedOut',
  context: { linkUsed: false, cookieCaptured: false },
  states: {
    signedOut: {
      on: {
        REQUEST_LINK: { target: 'linkSent' },
        REQUEST_LINK_FOR_BAD_EMAIL: { target: 'emailRejected' },
        VISIT_DASHBOARD: { target: 'signedOut' },
        OPEN_USED_LINK: ({ context }) => (context.linkUsed ? { target: 'linkRejected' } : undefined),
        REPLAY_CAPTURED_COOKIE: ({ context }) => (context.cookieCaptured ? { target: 'signedOut' } : undefined)
      }
    },
    emailRejected: { on: { REQUEST_LINK: { target: 'linkSent' } } },
    linkSent: {
      on: {
        OPEN_LINK: { target: 'confirming' },
        OPEN_TAMPERED_LINK: { target: 'uncheckedLink' }
      }
    },
    confirming: {
      on: {
        SIGN_IN: ({ context }) => ({ target: 'dashboard', context: { ...context, linkUsed: true } }),
        SIGN_IN_AS_SOMEONE_ELSE: { target: 'linkRejected' }
      }
    },
    uncheckedLink: { on: { SIGN_IN: { target: 'linkRejected' } } },
    linkRejected: { on: { TRY_AGAIN: { target: 'signedOut' } } },
    dashboard: {
      on: {
        VIEW_BROWSERS: { target: 'browsers' },
        SIGN_OUT: signOut,
        VISIT_SIGNIN: { target: 'dashboard' },
        REPLAY_LIVE_COOKIE: { target: 'dashboard' }
      }
    },
    browsers: {
      on: {
        VIEW_DASHBOARD: { target: 'dashboard' },
        SIGN_OUT: signOut
      }
    }
  }
});

const fetchLatestNonce = async (email) => {
  const response = await fetch(`${process.env.E2E_BASE_URL}/dev/nonces?email=${encodeURIComponent(email)}`);
  const { nonce } = await response.json();
  return nonce;
};

const noBrowserSut = { create: () => ({ send: () => {} }) };
const plan = await testPaths(signInMachine, {
  pathGenerator: 'edges',
  sut: noBrowserSut
});
const walks = plan.results.map((result) => result.path);

const routeOf = (path) =>
  ['signedOut', ...path.steps.map((step) => `${step.event.type} → ${step.state.value}`)].join(' → ');

const pushExpiryBack = (nonce) => nonce.replace(/\.(\d+)\./, (_, expires) => `.${Number(expires) + 60_000}.`);

const pageSut = (page, testInfo) => {
  let usedNonce = null;
  let capturedCookie = null;
  const sessionCookie = async (page) => {
    const cookie = (await page.context().cookies()).find(({ name }) => name === 'session');
    expect(cookie, 'a session cookie should be set').toBeTruthy();
    return cookie;
  };
  const replayCookie = async (page, cookie) => {
    await page.context().clearCookies();
    await page.context().addCookies([cookie]);
    await page.goto('/');
  };
  return createPlaywrightSut(page, {
    testInfo,
    step: (name, body) => test.step(name, body),
    oracles: FAIL_ONLY_ON_SERVER_ERRORS,
    reset: async (page) => {
      await page.context().clearCookies();
      await page.goto('/signin');
    },
    events: {
      REQUEST_LINK: async (page) => {
        await page.getByLabel('Email').fill(EMAIL);
        await page.getByRole('button', { name: 'Continue' }).click();
      },
      REQUEST_LINK_FOR_BAD_EMAIL: async (page) => {
        await page.getByLabel('Email').fill(EMAIL_ONLY_THE_BROWSER_ACCEPTS);
        await page.getByRole('button', { name: 'Continue' }).click();
      },
      VISIT_DASHBOARD: (page) => page.goto('/'),
      OPEN_LINK: async (page) => {
        usedNonce = await fetchLatestNonce(EMAIL);
        await page.goto(`/continue?nonce=${usedNonce}`);
      },
      OPEN_TAMPERED_LINK: async (page) => page.goto(`/continue?nonce=${pushExpiryBack(await fetchLatestNonce(EMAIL))}`),
      OPEN_USED_LINK: (page) => page.goto(`/continue?nonce=${usedNonce}`),
      SIGN_IN: async (page) => {
        await page.getByLabel('Email').fill(EMAIL);
        await page.getByRole('button', { name: 'Sign In' }).click();
      },
      // A link that reached the wrong person must not sign them in as someone else.
      SIGN_IN_AS_SOMEONE_ELSE: async (page) => {
        await page.getByLabel('Email').fill(OTHER_EMAIL);
        await page.getByRole('button', { name: 'Sign In' }).click();
      },
      TRY_AGAIN: (page) => page.getByRole('link', { name: /Get a new link|Use a different email/ }).click(),
      VIEW_BROWSERS: (page) => page.goto('/browsers'),
      VIEW_DASHBOARD: (page) => page.goto('/'),
      VISIT_SIGNIN: (page) => page.goto('/signin'),
      REPLAY_LIVE_COOKIE: async (page) => replayCookie(page, await sessionCookie(page)),
      REPLAY_CAPTURED_COOKIE: (page) => replayCookie(page, capturedCookie),
      SIGN_OUT: async (page) => {
        capturedCookie = await sessionCookie(page);
        await page.getByRole('button', { name: 'Sign out' }).click();
      }
    },
    states: {
      signedOut: async (page) => {
        await expect(page).toHaveURL(/\/signin$/);
        await expect(page.getByLabel('Email')).toBeVisible();
      },
      emailRejected: async (page) => {
        await expect(page.getByRole('alert')).toHaveText('A valid email address is required.');
        await expect(page.getByLabel('Email')).toBeVisible();
      },
      linkSent: async (page) => {
        await expect(page).toHaveURL(/\/signin$/);
        await expect(page.getByText('To sign in, click the link sent to')).toBeVisible();
        await expect(page.getByText(EMAIL)).toBeVisible();
        await expect(page.getByRole('alert')).toHaveCount(0);
      },
      confirming: async (page) => {
        await expect(page.getByLabel('Email')).toHaveValue(EMAIL);
        await expect(page.getByRole('button', { name: 'Sign In' })).toBeVisible();
        for (const [name, href] of [
          ['Terms of Use', '/terms'],
          ['Privacy Policy', '/privacy-policy']
        ]) {
          await expect(page.getByRole('link', { name })).toHaveAttribute('href', href);
          await expect(page.getByRole('link', { name })).toHaveAttribute('target', '_blank');
        }
      },
      uncheckedLink: async (page) => {
        await expect(page).toHaveURL(/\/continue\?nonce=/);
        await expect(page.getByRole('button', { name: 'Sign In' })).toBeVisible();
      },
      linkRejected: async (page) => {
        await expect(page.getByRole('alert')).toHaveText('The sign-in link is invalid or has expired.');
        await expect(page.getByRole('link', { name: /Get a new link|Use a different email/ })).toBeVisible();
        await expect(page.getByRole('button', { name: 'Sign In' })).toHaveCount(0);
      },
      dashboard: async (page) => {
        await expect(page).toHaveURL('/');
        await expect(page.getByRole('link', { name: 'Launch a browser' })).toHaveAttribute('href', '/browsers/launch');
      },
      browsers: async (page) => {
        await expect(page).toHaveURL('/browsers');
        await expect(page.getByRole('link', { name: 'Launch a browser' })).toHaveAttribute('href', '/browsers/launch');
      }
    }
  });
};

test.describe('sign-in model', () => {
  test('the walks cover every state and transition', async ({}, testInfo) => {
    await testInfo.attach('coverage', {
      body: `${walks.length} walks\n${walks.map(routeOf).join('\n')}\n\n${formatTestCoverage(plan.coverage)}`,
      contentType: 'text/plain'
    });
    assertTestCoverage(plan.coverage, { states: 1, transitions: 1 });
  });

  walks.forEach((path, i) => {
    test(`walk ${i + 1}: ${routeOf(path)}`, async ({ page }, testInfo) => {
      await testPaths(signInMachine, { paths: [path], sut: pageSut(page, testInfo) });
    });
  });
});
