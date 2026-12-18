import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { setup } from 'xstate';
import { standardSchemaValidator } from 'xstate/validation';
import { z } from 'zod';
import { testPaths, formatTestCoverage, assertTestCoverage } from '@xstate/test/paths';
import { createPlaywrightSut } from '@xstate/test/playwright';

const role = z.enum(['User', 'Admin']);
const noRole = z.object({ role: z.null() });
const hasRole = z.object({ role });

const invitationMachine = setup({
  validator: standardSchemaValidator(),
  schemas: { context: z.object({ role: role.nullable() }) },
  states: {
    noInvite: { schemas: { context: noRole } },
    pending: { schemas: { context: hasRole } },
    member: { schemas: { context: hasRole } }
  }
}).createMachine({
  id: 'invitation',
  context: { role: null },
  initial: 'noInvite',
  states: {
    noInvite: {
      initial: 'roster',
      states: {
        roster: {
          description: 'Collaborators, no row for pat.',
          on: { OPEN_INVITE: { target: 'inviting' } }
        },
        inviting: {
          description: 'Invite form with one email.',
          on: {
            SUBMIT_INVITES: { target: '#invitation.pending.live.sent', context: { role: 'User' } },
            CANCEL: { target: 'roster' }
          }
        }
      }
    },
    pending: {
      initial: 'live',
      states: {
        live: {
          description: 'The newest link works.',
          initial: 'sent',
          states: {
            sent: {
              description: 'The "Invite sent" page.',
              on: {
                INVITEE_OPENS_LINK: { target: 'confirming' },
                INVITEE_OPENS_LINK_SIGNED_IN: { target: '#invitation.member.joined' },
                INVITEE_OPENS_LINK_AS_OTHER: { target: 'wrongAccount' }
              }
            },
            confirming: {
              description: 'pat, signed out, on /continue.',
              on: { INVITEE_CONFIRMS: { target: '#invitation.member.joined' } }
            },
            wrongAccount: {
              description: 'pat is signed in as someone else: the link is not valid for that account.',
              on: { SIGN_OUT_AND_REOPEN: { target: 'confirming' } }
            }
          }
        }
      }
    },
    member: {
      initial: 'joined',
      states: {
        joined: { description: 'pat on /workspaces: the workspace is active, with the role from the invite.' }
      }
    }
  }
});

const fetchLatestNonce = async (email) => {
  const response = await fetch(`${process.env.E2E_BASE_URL}/dev/nonces?email=${encodeURIComponent(email)}`);
  const { nonce } = await response.json();
  return nonce;
};

const signIn = async (page, email) => {
  await page.goto('/signin');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByText('To sign in, click the link sent to')).toBeVisible();
  await page.goto(`/continue?nonce=${await fetchLatestNonce(email)}`);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL('/');
};

const noBrowserSut = { create: () => ({ send: () => {} }) };
const plan = await testPaths(invitationMachine, { pathGenerator: 'edges', sut: noBrowserSut });
const eventsOf = (path) => path.steps.map((step) => step.event.type).join(' ');
const isPrefixOfAnotherWalk = (path, all) =>
  all.some((other) => other !== path && eventsOf(other).startsWith(`${eventsOf(path)} `));
const walks = plan.results
  .map((result) => result.path)
  .filter((path) => path.steps.length > 0)
  .filter((path, _, all) => !isPrefixOfAnotherWalk(path, all));

const stateName = (value) =>
  typeof value === 'string' ? value : Object.entries(value).map(([key, child]) => `${key}.${stateName(child)}`)[0];
const routeOf = (path) =>
  ['noInvite.roster', ...path.steps.map((step) => `${step.event.type} → ${stateName(step.state.value)}`)].join(' → ');

const pageSut = (page, testInfo, path) => {
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `e2e-model-invite-admin-${suffix}@example.com`;
  const patEmail = `e2e-model-invite-pat-${suffix}@example.com`;
  const otherEmail = `e2e-model-invite-other-${suffix}@example.com`;
  const workspaceName = `Invite ${suffix}`;
  const contexts = [];
  let inviteePage = null;
  let patSignedIn = null;
  let otherSignedIn = null;

  const newPage = async () => {
    const context = await page.context().browser().newContext({ baseURL: testInfo.project.use.baseURL });
    contexts.push(context);
    return context.newPage();
  };

  const walkSends = (type) => path.steps.some((step) => step.event.type === type);
  const signInInviteesBeforeInviting = async () => {
    if (walkSends('INVITEE_OPENS_LINK_SIGNED_IN')) {
      patSignedIn = await newPage();
      await signIn(patSignedIn, patEmail);
    }
    if (walkSends('INVITEE_OPENS_LINK_AS_OTHER')) {
      otherSignedIn = await newPage();
      await signIn(otherSignedIn, otherEmail);
    }
  };

  const openLinkIn = async (invitee) => {
    inviteePage = invitee;
    await inviteePage.goto(`/continue?nonce=${await fetchLatestNonce(patEmail)}`);
  };

  const workspacesListFor = async (signedIn) => (await signedIn.request.get('/workspaces')).text();

  const sut = createPlaywrightSut(page, {
    testInfo,
    step: (name, body) => test.step(name, body),
    oracles: { pageError: true, unhandledRejection: true, http: 500 },
    reset: async (page) => {
      await page.context().clearCookies();
      await signInInviteesBeforeInviting();
      await signIn(page, adminEmail);
      await page.goto('/workspaces/create');
      await page.getByLabel('Workspace name').fill(workspaceName);
      await page.getByRole('button', { name: 'Create workspace' }).click();
      await expect(page).toHaveURL('/workspace');
    },
    events: {
      OPEN_INVITE: (page) => page.getByRole('link', { name: 'Invite', exact: true }).click(),
      CANCEL: (page) => page.getByRole('link', { name: 'Cancel' }).click(),
      SUBMIT_INVITES: async (page) => {
        await page.getByLabel('Email', { exact: true }).fill(patEmail);
        await page.getByRole('button', { name: 'Send invite' }).click();
      },
      INVITEE_OPENS_LINK: async () => openLinkIn(await newPage()),
      INVITEE_OPENS_LINK_SIGNED_IN: () => openLinkIn(patSignedIn),
      INVITEE_OPENS_LINK_AS_OTHER: () => openLinkIn(otherSignedIn),
      SIGN_OUT_AND_REOPEN: () => inviteePage.getByRole('button', { name: 'Sign out and open the link again' }).click(),
      INVITEE_CONFIRMS: async () => {
        await inviteePage.getByLabel('Email').fill(patEmail);
        await inviteePage.getByRole('button', { name: 'Sign In' }).click();
      }
    },
    states: {
      '#invitation.noInvite.roster': async (page) => {
        await expect(page).toHaveURL('/workspace');
        await expect(page.getByRole('row').filter({ hasText: patEmail })).toHaveCount(0);
      },
      '#invitation.noInvite.inviting': async (page) => {
        await expect(page).toHaveURL('/workspace/invite');
        await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
      },
      '#invitation.pending.live.sent': async (page) => {
        await expect(page).toHaveURL(/\/workspace\/invite\/sent\?email=/);
        await expect(page.getByRole('heading', { name: 'Invite sent' })).toBeVisible();
        await expect(page.getByText(patEmail)).toBeVisible();
      },
      '#invitation.pending.live.confirming': async () => {
        await expect(inviteePage).toHaveURL(/\/continue\?nonce=/);
        await expect(inviteePage.getByRole('heading', { name: 'Almost there' })).toBeVisible();
      },
      '#invitation.pending.live.wrongAccount': async () => {
        await expect(
          inviteePage.getByRole('heading', { name: 'This link is not valid for this account' })
        ).toBeVisible();
        await expect(inviteePage.getByText(`You are signed in as ${otherEmail}`)).toBeVisible();
        expect(await workspacesListFor(otherSignedIn)).not.toContain(workspaceName);
      },
      '#invitation.member.joined': async (_page, { context }) => {
        await expect(inviteePage).toHaveURL('/workspaces');
        const row = inviteePage.getByRole('row', { name: workspaceName });
        await expect(row).toContainText('Active');
        await expect(row).toContainText(context.role);
      }
    }
  });
  return { sut, close: () => Promise.all(contexts.map((context) => context.close())) };
};

test.describe('invitation model', () => {
  test('the walks cover every state and transition', async ({}, testInfo) => {
    await testInfo.attach('coverage', {
      body: `${walks.length} walks\n${walks.map(routeOf).join('\n')}\n\n${formatTestCoverage(plan.coverage)}`,
      contentType: 'text/plain'
    });
    assertTestCoverage(plan.coverage, { transitions: 1, stateNodes: 1 });
    expect(plan.coverage.transitions.unknown).toEqual([]);
    expect(plan.coverage.stateNodes.unknown).toEqual([]);
  });

  walks.forEach((path, i) => {
    test(`walk ${i + 1}: ${routeOf(path)}`, async ({ page }, testInfo) => {
      const { sut, close } = pageSut(page, testInfo, path);
      try {
        await testPaths(invitationMachine, { paths: [path], sut });
      } finally {
        await close();
      }
    });
  });
});
